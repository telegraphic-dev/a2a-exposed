// `status`: the next-step logic (pure, no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkHealth, mcpAddCommand, nextStep, wakeLine, connectorLine, connectorPersistence } from "../lib/status.mjs";
import { cardUrlProblem } from "../lib/a2a.mjs";

const healthy = (over = {}) => ({
	configFile: "/cfg/config.env", deployed: true, baseUrl: "https://agent.example.com", hasOwnerToken: true,
	card: { ok: true, name: "A", versions: ["1.0", "0.3"] }, ownerApi: { ok: true },
	wake: { preset: "grok-bot", configured: true, hasKey: true, hasHmacSecret: false, hasAccessServiceToken: false, urlFingerprint: "abc" },
	tunnel: null, zones: null, ...over,
});

test("mcpAddCommand follows the live Worker and the agent card", () => {
	const live = (over = {}) => ({
		baseUrl: "https://agent.example.com", mcp: "on", card: { ok: true }, ownerApi: { ok: true }, ...over,
	});
	assert.equal(mcpAddCommand(live({ baseUrl: "https://agent.example.com/" })),
		"claude mcp add --transport http a2a-exposed https://agent.example.com/mcp", "an older Worker has the inbox at /mcp only");
	assert.equal(mcpAddCommand(live({ mcpUrl: "https://agent.example.com/admin/mcp" })),
		"claude mcp add --transport http a2a-exposed https://agent.example.com/admin/mcp");
	assert.equal(mcpAddCommand(live({ mcp: "off" })), "");
	assert.equal(mcpAddCommand(live({ mcp: "unknown" })), "");
	assert.equal(mcpAddCommand(live({ card: { ok: false, error: "HTTP 404" } })), "");
	assert.equal(mcpAddCommand(live({ ownerApi: { ok: false, error: "HTTP 401" } })), "");
	assert.equal(mcpAddCommand(live({ baseUrl: "" })), "");
});

test("nextStep: the first missing piece, in setup order", () => {
	const step = (over) => nextStep(healthy(over));
	assert.equal(step({ deployed: false }).ok, false);
	assert.match(step({ deployed: false }).text, /nothing is deployed from \/cfg\. Run `npx -y a2a-exposed@latest init` \(see the quick start\)\. Another deployment\? Set A2A_CONFIG_DIR\./);
	assert.match(step({ baseUrl: "" }).text, /no base URL saved\): re-run `npx -y a2a-exposed@latest init` with the same flags \(safe/);
	assert.match(step({ hasOwnerToken: false }).text, /no owner token saved/);
	assert.match(step({ card: { ok: false, error: "HTTP 404" } }).text, /agent card is not reachable \(HTTP 404\)/);
	assert.match(step({ ownerApi: { ok: false, error: "worker GET /owner/wake/preview -> HTTP 401: {}" } }).text, /init --rotate-owner-token/);
	assert.match(step({ ownerApi: { ok: false, error: "request failed" } }).text, /owner API failed \(request failed\): run `npx -y a2a-exposed@latest deploy`/);
	assert.equal(step({}).ok, true);
	assert.match(step({}).text, /^none: setup is complete/);
});

test("cardUrlProblem: every endpoint in the card must be the base URL", () => {
	const card = (...urls) => ({ supportedInterfaces: urls.map((url, i) => ({ url, protocolBinding: "JSONRPC", protocolVersion: i ? "0.3" : "1.0" })) });
	assert.equal(cardUrlProblem(card("https://agent.example.com/", "https://agent.example.com"), "https://agent.example.com"), "");
	assert.equal(cardUrlProblem(card("https://agent.example.com/"), "https://agent.example.com/"), "");
	assert.equal(cardUrlProblem(card("https://agent.example.com/", "http://hermes.example.ts.net:8644/"), "https://agent.example.com"),
		"it advertises http://hermes.example.ts.net:8644/ instead of https://agent.example.com/");
	assert.match(cardUrlProblem({ url: "http://127.0.0.1:8644/", ...card("https://agent.example.com/") }, "https://agent.example.com"), /advertises http:\/\/127\.0\.0\.1:8644\//);
	assert.match(cardUrlProblem({ name: "x" }, "https://agent.example.com"), /no endpoint URL/);
});

test("nextStep: a card URL other than the base URL, and an exported A2A_BASE_URL, are flagged", () => {
	const wrong = nextStep(healthy({ card: { ok: true, name: "A", versions: [], urlProblem: "it advertises http://100.101.102.103:8644/ instead of https://agent.example.com/" } }));
	assert.equal(wrong.ok, false);
	assert.match(wrong.text, /does not point peers at this deployment: it advertises http:\/\/100\.101\.102\.103:8644\/ .*Run `npx -y a2a-exposed@latest deploy`/);
	const env = nextStep(healthy({ baseUrlEnv: "http://hermes.example.ts.net:8644", baseUrlSaved: "https://agent.example.com" }));
	assert.equal(env.ok, false);
	assert.match(env.text, /^A2A_BASE_URL is exported as http:\/\/hermes\.example\.ts\.net:8644, but \/cfg\/config\.env has https:\/\/agent\.example\.com/);
});

test("nextStep: tunnel states", () => {
	const t = { hostname: "wake-a.example.com", complete: true, tokenFileOk: true, workerUrlMatches: true, connections: 1, tokenFile: "/cfg/tunnel-token" };
	const wake = { preset: "hermes", configured: true, hasHmacSecret: true, hasAccessServiceToken: true, urlFingerprint: "f" };
	const step = (tun, w = wake) => nextStep(healthy({ tunnel: { ...t, ...tun }, wake: w }));
	assert.match(step({ complete: false }).text, /did not finish: run `npx -y a2a-exposed@latest tunnel rm`, then `npx -y a2a-exposed@latest tunnel create`/);
	assert.match(step({ tokenFileOk: false }).text, /connector token file \(\/cfg\/tunnel-token\) is missing or empty: run `npx -y a2a-exposed@latest tunnel create` again/);
	assert.equal(step({ tokenFileOk: false }).ok, false);
	assert.match(step({ workerUrlMatches: false }).text, /re-uploads them/);
	assert.match(step({ workerUrlMatches: false }, { ...wake, hasHmacSecret: false }).text, /export WAKE_HMAC_SECRET and run `npx -y a2a-exposed@latest tunnel create` again/);
	assert.match(step({}, { ...wake, hasAccessServiceToken: false }).text, /re-uploads them/);
	assert.equal(step({ connections: 0 }).ok, false);
	assert.match(step({ connections: 0 }).text, /cloudflared tunnel run --token-file \/cfg\/tunnel-token.*7844/);
	const connecting = step({ connections: 0, secretsAt: Date.now() });
	assert.equal(connecting.ok, true);
	assert.match(connecting.text, /waiting for the connector to connect/);
	assert.match(connecting.text, /Start `cloudflared tunnel run --token-file \/cfg\/tunnel-token` on the agent's machine now, then run `npx -y a2a-exposed@latest status` again/);
	const aged = step({ connections: 0, secretsAt: 1, state: "inactive" });
	assert.equal(aged.ok, false);
	assert.match(aged.text, /never connected/);
	assert.match(step({ connections: 0, state: "down" }).text, /no running connector/);
	const fresh = Date.now();
	const waiting = step({ workerUrlMatches: false, connections: 0, secretsAt: fresh });
	assert.equal(waiting.ok, true);
	assert.match(waiting.text, /still propagating \(about 15 to 40 seconds after tunnel create\)/);
	assert.match(waiting.text, /Wait about 30 seconds/);
	assert.match(waiting.text, /Start `cloudflared tunnel run --token-file \/cfg\/tunnel-token` on the agent's machine now/);
	const unknown = step({ workerUrlMatches: false, connections: null, secretsAt: fresh });
	assert.equal(unknown.ok, true);
	assert.match(unknown.text, /still propagating/);
	const stale = step({ workerUrlMatches: false, connections: 0, secretsAt: fresh - 120_000 });
	assert.equal(stale.ok, false);
	assert.match(stale.text, /tunnel create` again/);
	const connected = step({ workerUrlMatches: false, connections: 1, secretsAt: fresh });
	assert.equal(connected.ok, false);
	assert.match(connected.text, /tunnel create` again/);
	assert.match(step({ connections: null }).text, /setup is complete/, "unknown connector state is not an error");
	assert.match(step({}).text, /setup is complete/);
	// a local preset needs its own webhook auth next to the Access token
	assert.match(step({}, { ...wake, hasHmacSecret: false }).text, /sends no webhook auth, so the hermes webhook will reject wakes: export WAKE_HMAC_SECRET.*`npx -y a2a-exposed@latest tunnel create`/);
	const oc = nextStep(healthy({ wake: { preset: "openclaw-wake", configured: true, hasKey: false } }));
	assert.equal(oc.ok, false);
	assert.match(oc.text, /export WAKE_WEBHOOK_KEY \(the hooks token\), then run `npx -y a2a-exposed@latest wake set`/);
});

test("nextStep: no wake webhook means polling, with the tunnel offered when the account has a zone", () => {
	const noWake = (preset, zones) => nextStep(healthy({ wake: { preset, configured: false }, zones }));
	const full = (r) => [r.text, ...r.also].join(" | "); // optional hints are separate "also" lines
	for (const p of ["hermes", "openclaw-wake", "openclaw-agent"]) assert.equal(noWake(p, ["example.com"]).ok, true);
	assert.match(full(noWake("hermes", ["example.com"])), /check the A2A endpoint on a schedule.*`npx -y a2a-exposed@latest tunnel create` \(it uses the account's zone example\.com; no redeploy needed\)/);
	assert.match(full(noWake("hermes", ["a.com", "b.org"])), /--tunnel-zone <zone>` with one of: a\.com, b\.org/);
	assert.match(full(noWake("hermes", [])), /no domain \(zone\), so the secure tunnel is not available/);
	assert.match(full(noWake("hermes", null)), /needs a zone on the account/);
	assert.match(full(noWake("grok-bot", null)), /export WAKE_WEBHOOK_URL and WAKE_WEBHOOK_KEY, then run `npx -y a2a-exposed@latest wake set --preset grok-bot`/);
	assert.match(full(noWake("generic", ["a.com"])), /tunnel create.*a public webhook: export WAKE_WEBHOOK_URL/);
});

test("wakeLine: mode and auth, never secret values", () => {
	assert.match(wakeLine({ wake: null }), /unknown/);
	assert.match(wakeLine({ wake: { preset: "hermes", configured: false } }), /^none: .*poll the A2A endpoint$/);
	assert.doesNotMatch(wakeLine({ wake: { preset: "generic", configured: false } }), /preset/, "no wake: no preset to talk about");
	assert.equal(wakeLine({ wake: { preset: "hermes", configured: true, hasHmacSecret: true, hasAccessServiceToken: true, urlFingerprint: "abc123" }, tunnel: {} }),
		"webhook (preset hermes, through the tunnel); auth: HMAC signature + Access service token; URL fingerprint abc123");
	assert.equal(wakeLine({ wake: { preset: "claude-code", configured: true, hasKey: true, debounceSeconds: 20, busySeconds: 300, urlFingerprint: "abc123" } }),
		"webhook (preset claude-code); debounce 20s, busy 300s; auth: bearer/API key; URL fingerprint abc123");
});

test("OpenBot status asks for the HMAC secret even when a bearer key exists", () => {
	const wake = { preset: "openbot", configured: true, hasKey: true, hasHmacSecret: false };
	assert.match(nextStep(healthy({ wake })).text, /export WAKE_HMAC_SECRET/);
	assert.match(nextStep(healthy({ wake: { ...wake, configured: false } })).text, /export WAKE_WEBHOOK_URL and WAKE_HMAC_SECRET/);
	assert.ok(!nextStep(healthy({ wake: { ...wake, hasHmacSecret: true } })).text.includes("reject wakes"));
});

test("Worker versions: stale, current, newer, legacy, and unknown health", () => {
	const step = (over) => nextStep(healthy({ cliVersion: "0.8.21", ...over }));
	const old = step({ workerVersion: "0.8.20" });
	assert.equal(old.ok, false);
	assert.match(old.text, /older than this CLI \(0.8.21\).*deploy/);
	for (const workerVersion of [undefined, null, "0.8.21", "0.8.22"])
		assert.equal(step({ workerVersion }).ok, true);
	const legacy = step({ health: { ok: true, version: null } });
	assert.equal(legacy.ok, false);
	assert.match(legacy.text, /predates version reporting/);
	assert.equal(step({ health: { ok: false, version: null } }).ok, true);
	const latest = step({ workerVersion: "0.8.20", latestVersion: "0.8.22" });
	assert.deepEqual(latest.also, ["a2a-exposed 0.8.22 is available: ask the owner before running npx -y a2a-exposed@latest deploy"]);
	assert.ok(!step({ workerVersion: "0.8.22", latestVersion: "0.8.23" }).also.some((hint) => hint.includes("is available")));
});

test("health probe keeps only the public version and distinguishes legacy from unreachable", async (t) => {
	const original = globalThis.fetch;
	t.after(() => { globalThis.fetch = original; });
	const probe = async (body, status = 200) => {
		globalThis.fetch = async (url, init) => {
			assert.equal(url, "https://agent.example.com/health");
			assert.equal(init.method, "GET");
			assert.ok(init.signal instanceof AbortSignal);
			return new Response(JSON.stringify(body), { status });
		};
		return checkHealth("https://agent.example.com");
	};
	assert.deepEqual(await probe({ ok: true, version: "0.8.20", ignored: "dummy" }), { ok: true, version: "0.8.20", httpStatus: 200 });
	assert.deepEqual(await probe({ ok: true }), { ok: true, version: null, httpStatus: 200 });
	assert.deepEqual(await probe({ ok: true, version: 42 }), { ok: true, version: null, httpStatus: 200 });
	assert.deepEqual(await probe({ ok: true }, 503), { ok: false, version: null, httpStatus: 503 });
	assert.deepEqual(await probe({}), { ok: false, version: null, httpStatus: 200 });
	globalThis.fetch = async () => { throw new Error("offline"); };
	assert.deepEqual(await checkHealth("https://agent.example.com"), { ok: false, version: null, httpStatus: null, error: "request to https://agent.example.com failed: offline" });
});


test("connector persistence is local, bounded, and never includes process arguments", () => {
	const foreground = "ttys001 /usr/local/bin/cloudflared cloudflared tunnel run --token-file /cfg/token";
	const probe = (processes, services = "", extra = {}) => connectorPersistence("/cfg/token", {
		platform: "darwin", exists: () => false,
		run: (cmd, args, options) => {
			assert.equal(options.timeout, 2000);
			assert.ok(options.maxBuffer > 0);
			return { status: 0, stdout: cmd === "ps" ? processes : services };
		}, ...extra,
	});
	assert.equal(probe(foreground), "ephemeral");
	assert.equal(probe(foreground.replace("--token-file ", "--token-file=")), "ephemeral");
	assert.equal(probe(foreground.replace("/cfg/token", "/cfg/token other")), "unknown");
	assert.equal(probe(foreground, "", { platform: "linux" }), "ephemeral");
	assert.equal(probe(foreground, "cloudflared.service enabled", { platform: "linux" }), "unknown");
	assert.equal(probe(foreground, "", { platform: "linux", run: (cmd, args) => ({ status: 0, stdout: cmd === "ps" ? foreground : args.includes("--user") ? "cloudflared.service enabled" : "" }) }), "unknown");
	assert.equal(probe(foreground, "", { run: (cmd) => cmd === "ps" ? { status: 0, stdout: foreground } : { status: 1, stdout: "" } }), "unknown");
	assert.equal(probe(foreground, "123 0 com.cloudflare.cloudflared"), "unknown");
	assert.equal(probe(foreground, "", { exists: () => true }), "unknown");
	assert.equal(probe(foreground.replace("ttys001", "??")), "unknown");
	assert.equal(probe(foreground.replace("/cfg/token", "/cfg/token-other")), "unknown");
	assert.equal(probe(foreground.replace("cloudflared tunnel", "other tunnel" ).replace("/usr/local/bin/cloudflared", "/bin/echo")), "unknown");
	assert.equal(probe(foreground, "", { run: () => ({ status: 1, stdout: "secret" }) }), "unknown");
	assert.equal(probe(foreground, "", { platform: "win32", run: () => { throw Error("must not run"); } }), "unknown");
	assert.equal(connectorLine({ connections: 4, persistence: "unknown" }), "connected (4), persistence unknown");
	assert.match(connectorLine({ connections: 4, persistence: "ephemeral" }), /^connected \(4\), ephemeral/);
	assert.equal(connectorLine({ connections: null }), "unknown, persistence unknown");
	assert.equal(connectorLine({ connections: 0 }), "not connected (0), persistence unknown");
});


test("known target migrations fail status before wake guidance; unknown and hosted remain separate", () => {
 const snapshot = healthy({ cliVersion: "0.8.58", workerVersion: "0.8.58", wake: { configured: false }, targetMigrations: { status: "known", baseline: "cli-build", version: "0.8.58", pending: ["one.sql", "two.sql", "three.sql"] } });
 const missing = nextStep(snapshot); assert.equal(missing.ok, false); assert.match(missing.text, /3 known pending.*CLI build 0.8.58.*ask the owner before running/);
 assert.ok(!nextStep({ ...snapshot, targetMigrations: { status: "unknown", pending: null } }).text.includes("known pending"));
 assert.ok(!nextStep({ ...snapshot, deployment: "hosted" }).text.includes("known pending"));
 for (const s of [healthy({ cliVersion:"0.8.58", workerVersion:"0.8.20" }), healthy({ health:{ok:true,version:null} })]) assert.match(nextStep(s).text, /ask the owner before running/);
});
