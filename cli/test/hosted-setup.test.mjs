import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseEnv } from "../lib/config.mjs";
import { setupSession } from "../lib/hosted.mjs";
import { deviceLogin } from "../lib/account.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const grant = "a2asg_" + "a".repeat(64), owner = "a2aot_" + "x".repeat(43);
const capabilities = { scopes: ["agents:create", "agents:owner-token", "wake:write", "wake:test"], wake: { presets: ["generic", "hermes"], secure_link_create: false } };

test("hosted prepare capacity errors report the wait without retrying or writing a reference", () => {
	const f = fixture(); f.save("HOSTED_AGENT_NAME=sample-agent\n");
	const message = "This setup grant has 20 unused references. Wait 544 seconds before uploading another draft.";
	try {
		const cases = [
			{ header: "321", body: 544, expected: 321 },
			{ body: 544, expected: 544 },
			{ header: "0", body: 544, expected: 0 },
			{ header: new Date(Date.now() + 120_000).toUTCString(), body: 544, date: true },
			{ header: "Thu, 01 Jan 1970 00:00:00 GMT", body: 544, expected: 0 },
			{ header: "invalid", body: 544, expected: 544 },
			{ header: "999999999999999999999", body: 544, expected: 544 },
			{ header: "-1", body: 544, expected: 544 },
			{ header: "1.5", body: 544, expected: 544 },
			{ header: "invalid", body: -1 },
			{ body: "544" },
			{},
		];
		for (const [index, item] of cases.entries()) {
			const reference = path.join(f.dir, `reference-${index}`), log = path.join(f.dir, `requests-${index}`);
			const before = fs.readFileSync(f.config, "utf8");
			const r = f.run(["wake", "prepare", "--agent", "sample-agent", "--url", "https://receiver.example/wake", "--preset", "generic", "--reference-file", reference, "--json"], {
				"https://control.example/api/v1/setup/capabilities": { status: 200, body: { ...capabilities, wake: { ...capabilities.wake, secret_reference: true } } },
				"https://control.example/api/v1/agents/sample-agent/wake": { status: 200, body: { version: 1 } },
				"https://control.example/api/v1/agents/sample-agent/wake/reference": { status: 429, headers: item.header === undefined ? {} : { "Retry-After": item.header }, body: { error: "too_many_references", message, retry_after: item.body, token: grant, proof: owner } },
			}, { A2A_TEST_FETCH_LOG: log });
			assert.equal(r.status, 1, r.stdout + r.stderr);
			const result = JSON.parse(r.stdout);
			assert.equal(result.code, "too_many_references"); assert.equal(result.message, message);
			if (item.date) assert.ok(result.retry_after > 0 && result.retry_after <= 120);
			else assert.equal(result.retry_after, item.expected);
			assert.match(result.next, /wake prepare.*no automatic retry/);
			if (result.retry_after !== undefined) assert.ok(result.next.includes(`Wait ${result.retry_after} seconds`));
			else assert.match(result.next, /expire/);
			assert.equal(fs.existsSync(reference), false); assert.equal(fs.readFileSync(f.config, "utf8"), before);
			const calls = fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
			assert.deepEqual(calls.filter(c => c.method !== "GET").map(c => c.method), ["POST"]);
			for (const secret of [owner, grant]) assert.ok(!(r.stdout + r.stderr).includes(secret));
		}
		for (const [index, body] of [{ error: "too_many_references", message, retry_after: 544 }, { error: "too_many_references", message: owner + "\u001b[31m", retry_after: 544 }, { error: "unknown_code", message: owner }].entries()) {
			const r = f.run(["hosted", "list"], { "https://control.example/api/v1/tenants": { status: 429, body } });
			assert.equal(r.status, 1);
			if (index === 0) { assert.match(r.stdout, /too_many_references: Wait 544 seconds/); assert.ok(r.stdout.includes(message)); }
			else { assert.ok(!(r.stdout + r.stderr).includes(owner)); assert.doesNotMatch(r.stdout, /\u001b/); }
			if (index === 2) assert.match(r.stdout, /http_429/);
		}
	} finally { f.clean(); }
});

function fixture() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hosted-setup-"));
	const configDir = path.join(dir, "config"); fs.mkdirSync(configDir);
	const config = path.join(configDir, "config.env"), routes = path.join(dir, "routes.json");
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(A2A_|CONTROL_|HOSTED_|WAKE_|UPSTREAM_|PEER_|EVENT_|APPROVAL_|FEEDBACK_|CF_|CLOUDFLARE_)/.test(key)));
	Object.assign(env, { A2A_CONFIG_DIR: configDir, A2A_NO_UPDATE_CHECK: "1", DO_NOT_TRACK: "1", A2A_TEST_FETCH_ROUTES: routes });
	return {
		dir, config, env,
		save(extra = "") { fs.writeFileSync(config, `HOSTED_SETUP_URL=https://control.example\nHOSTED_SETUP_TOKEN=${grant}\n${extra}`, { mode: 0o600 }); },
		run(args, replies = {}, extra = {}) {
			fs.writeFileSync(routes, JSON.stringify({ "https://control.example/api/v1/setup/capabilities": { status: 200, body: capabilities }, ...replies }));
			return spawnSync(process.execPath, ["--import", path.join(root, "test/fetch-stub.mjs"), path.join(root, "bin/a2a-exposed.mjs"), ...args], { encoding: "utf8", env: { ...env, ...extra } });
		},
		clean() { fs.rmSync(dir, { recursive: true, force: true }); },
	};
}

test("missing capabilities stops discovery and scoped login before approval without changing config", () => {
	const f = fixture();
	try {
		for (const saved of [false, true]) {
			if (saved) f.save("UNRELATED=retained\n");
			const before = saved ? fs.readFileSync(f.config, "utf8") : undefined;
			for (const body of [{ error: "not_found", token: grant, message: owner }, "<html>Not found</html>", ""]) {
				for (const command of [["hosted", "capabilities"], ["login", "--machine", "workstation", "--scopes", capabilities.scopes.join(" ")]]) {
					for (const json of [false, true]) {
						const log = path.join(f.dir, "discovery-log"); fs.writeFileSync(log, "");
						const r = f.run([...command, "--control-url", "https://control.example", ...(json ? ["--json"] : [])], {
							"https://control.example/api/v1/setup/capabilities": { status: 404, body },
						}, { A2A_TEST_FETCH_LOG: log });
						assert.equal(r.status, 1, r.stdout + r.stderr);
						const next = json ? JSON.parse(r.stdout).next : r.stdout;
						if (json) assert.equal(JSON.parse(r.stdout).code, "unsupported");
						else assert.match(next, /unsupported:/);
						assert.match(next, /--control-url.*dashboard.*hosted MCP.*human confirmation/);
						assert.match(next, /no setup approval was requested/);
						assert.doesNotMatch(next, /Run hosted capabilities/);
						const calls = fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
						assert.equal(calls.length, 1); assert.equal(calls[0].method, "GET");
						assert.equal(calls[0].headers.authorization, undefined);
						assert.equal(fs.existsSync(f.config), saved);
						if (saved) assert.equal(fs.readFileSync(f.config, "utf8"), before);
						for (const secret of [owner, grant]) assert.ok(!(r.stdout + r.stderr).includes(secret));
					}
				}
			}
		}
	} finally { f.clean(); }
});

test("other discovery failures and agent not-found retain their distinct results", () => {
	const f = fixture(); f.save();
	try {
		for (const [status, body, code] of [[401, { error: "invalid_grant" }, "invalid_grant"], [403, { error: "insufficient_scope" }, "insufficient_scope"], [503, { error: "unavailable" }, "unavailable"], [200, {}, "unsupported"], [200, "not json", "unavailable"]]) {
			const r = f.run(["hosted", "capabilities", "--json"], { "https://control.example/api/v1/setup/capabilities": { status, body } });
			assert.equal(r.status, 1); assert.equal(JSON.parse(r.stdout).code, code);
		}
		const r = f.run(["hosted", "list", "--json"], { "https://control.example/api/v1/tenants": { status: 404, body: { error: "not_found" } } });
		assert.equal(r.status, 1); assert.equal(JSON.parse(r.stdout).code, "not_found");
	} finally { f.clean(); }
});

test("setup environment overrides never borrow saved credential halves", () => {
	const saved = { HOSTED_SETUP_URL: "https://control.example", HOSTED_SETUP_TOKEN: grant };
	assert.deepEqual(setupSession({ HOSTED_SETUP_URL: "https://other.example" }, saved), { origin: "https://other.example", token: "" });
	assert.deepEqual(setupSession({ HOSTED_SETUP_TOKEN: "override" }, saved), { origin: "", token: "override" });
});

test("scoped approval saves only the setup grant and never prints credentials", () => {
	const f = fixture();
	try {
		const r = f.run(["login", "--control-url", "https://control.example", "--machine", "test workstation", "--scopes", capabilities.scopes.join(" "), "--json"], {
			"https://control.example/api/auth/device/code": { status: 200, body: { device_code: "private-device", user_code: "ABCD2345", verification_uri_complete: "https://control.example/app/device?user_code=ABCD2345", expires_in: 10, interval: 1 } },
			"https://control.example/api/auth/device/token": { status: 200, body: { access_token: grant, scope: capabilities.scopes.join(" ") } },
		}, { A2A_POLL_SCALE: "0.001" });
		assert.equal(r.status, 0, r.stderr + r.stdout);
		assert.equal(JSON.parse(r.stdout).code, "approved");
		const saved = parseEnv(fs.readFileSync(f.config, "utf8"));
		assert.equal(saved.HOSTED_SETUP_TOKEN, grant);
		assert.equal(saved.CONTROL_TOKEN, undefined);
		assert.equal(fs.statSync(f.config).mode & 0o777, 0o600);
		assert.match(r.stderr, /ABCD2345/);
		assert.match(r.stderr, /Machine: test workstation/);
		assert.match(r.stderr, /Permissions: agents:create, agents:owner-token, wake:write, wake:test/);
		assert.ok(!r.stdout.includes(grant) && !r.stderr.includes(grant));
		assert.ok(!r.stdout.includes("private-device") && !r.stderr.includes("private-device"));
	} finally { f.clean(); }
});

const pendingFile = (f, machine, scope, origin = "https://control.example") =>
	path.join(f.dir, "config", `hosted-login-${crypto.createHash("sha256").update(JSON.stringify([origin, scope, machine])).digest("hex")}.json`);

test("a stopped scoped login collects its approval when the same command runs again", () => {
	const f = fixture();
	const code = (device, user) => ({ status: 200, body: { device_code: device, user_code: user, verification_uri_complete: `https://control.example/app/device?user_code=${user}`, expires_in: 600, interval: 1 } });
	const login = (extra = [], machine = "workstation") => ["login", "--control-url", "https://control.example", "--machine", machine, "--scopes", "agents:create wake:write", "--json", ...extra];
	const pending = { "https://control.example/api/auth/device/token": { status: 400, body: { error: "authorization_pending" } } };
	const file = pendingFile(f, "workstation", "agents:create wake:write"), laptop = pendingFile(f, "laptop", "agents:create wake:write"), log = path.join(f.dir, "log");
	const starts = () => fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse).filter((c) => c.url.endsWith("/device/code")).length;
	const run = (args, replies) => f.run(args, replies, { A2A_POLL_SCALE: "0.001", A2A_TEST_FETCH_LOG: log });
	try {
		const first = run(login(["--no-wait"]), { ...pending, "https://control.example/api/auth/device/code": code("private-one", "ABCD2345") });
		assert.equal(first.status, 0, first.stderr + first.stdout);
		const shown = JSON.parse(first.stdout);
		assert.equal(shown.code, "authorization_pending"); assert.equal(shown.user_code, "ABCD2345");
		assert.equal(shown.verification_uri_complete, "https://control.example/app/device?user_code=ABCD2345");
		assert.deepEqual(shown.scopes, ["agents:create", "wake:write"]); assert.ok(shown.expires_in > 500 && shown.expires_in <= 600);
		assert.ok(!(first.stdout + first.stderr).includes("private-one"));
		assert.ok(shown.next.includes('login --control-url https://control.example --machine=workstation --scopes "agents:create wake:write" --no-wait --json'), shown.next);
		assert.equal(fs.statSync(file).mode & 0o777, 0o600);
		// Still pending: the same code, not a new one.
		const again = run(login(["--no-wait"]), { ...pending, "https://control.example/api/auth/device/code": code("private-two", "WXYZ6789") });
		assert.equal(JSON.parse(again.stdout).user_code, "ABCD2345"); assert.equal(starts(), 1);
		// A different request never takes over the code.
		const other = run(login(["--no-wait"], "laptop"), { ...pending, "https://control.example/api/auth/device/code": code("private-two", "WXYZ6789") });
		assert.equal(JSON.parse(other.stdout).user_code, "WXYZ6789"); assert.equal(starts(), 2);
		const done = run(login([], "laptop"), { "https://control.example/api/auth/device/token": { status: 200, body: { access_token: grant, scope: "agents:create wake:write" } } });
		assert.equal(done.status, 0, done.stderr + done.stdout);
		assert.equal(JSON.parse(done.stdout).code, "approved"); assert.equal(starts(), 2);
		assert.equal(JSON.parse(fs.readFileSync(log, "utf8").trim().split("\n").at(-1)).url, "https://control.example/api/auth/device/token");
		assert.equal(JSON.parse(JSON.parse(fs.readFileSync(log, "utf8").trim().split("\n").at(-1)).body).device_code, "private-two");
		assert.equal(parseEnv(fs.readFileSync(f.config, "utf8")).HOSTED_SETUP_TOKEN, grant);
		assert.equal(fs.existsSync(laptop), false);
		// The first login still has its own code, and collects its own approval.
		const kept = run(login(["--no-wait"]), { ...pending, "https://control.example/api/auth/device/code": code("private-three", "MNPQ2345") });
		assert.equal(JSON.parse(kept.stdout).user_code, "ABCD2345"); assert.equal(starts(), 2);
		const firstGrant = `a2asg_${"e".repeat(64)}`;
		const resumed = run(login(), { "https://control.example/api/auth/device/token": { status: 200, body: { access_token: firstGrant, scope: "agents:create wake:write" } } });
		assert.equal(JSON.parse(resumed.stdout).code, "approved", resumed.stderr); assert.equal(starts(), 2);
		assert.equal(JSON.parse(JSON.parse(fs.readFileSync(log, "utf8").trim().split("\n").at(-1)).body).device_code, "private-one");
		const saved = parseEnv(fs.readFileSync(f.config, "utf8"));
		assert.equal(saved.HOSTED_SETUP_TOKEN, firstGrant); assert.equal(saved.HOSTED_SETUP_MACHINE, "workstation");
		assert.equal(fs.existsSync(file), false);
	} finally { f.clean(); }
});

test("a login repeated without --control-url finishes the one that waits for its approval", () => {
	const f = fixture(), log = path.join(f.dir, "log"), machine = "workstation", scope = "agents:create wake:write";
	const args = ["login", "--machine", machine, "--scopes", scope, "--no-wait", "--json"];
	const save = (origin, extra = {}) => fs.writeFileSync(pendingFile(f, extra.machine || machine, scope, origin), JSON.stringify({ origin, scope, machine, device_code: "private-one", user_code: "ABCD2345", verification_uri_complete: `${origin}/app/device?user_code=ABCD2345`, interval: 1, expires_ms: Date.now() + 60_000, ...extra }), { mode: 0o600 });
	const replies = {
		"https://site.example/api/v1/setup/capabilities": { status: 200, body: capabilities }, "https://stringphone.app/api/v1/setup/capabilities": { status: 200, body: capabilities },
		"https://site.example/api/auth/device/token": { status: 200, body: { access_token: grant, scope } },
		"https://stringphone.app/api/auth/device/code": { status: 200, body: { device_code: "private-new", user_code: "WXYZ6789", verification_uri_complete: "https://stringphone.app/app/device?user_code=WXYZ6789", expires_in: 600, interval: 1 } },
		"https://stringphone.app/api/auth/device/token": { status: 400, body: { error: "authorization_pending" } },
	};
	const run = () => { fs.writeFileSync(log, ""); return JSON.parse(f.run(args, replies, { A2A_POLL_SCALE: "0.001", A2A_TEST_FETCH_LOG: log }).stdout); };
	const reset = () => { fs.rmSync(path.join(f.dir, "config"), { recursive: true, force: true }); fs.mkdirSync(path.join(f.dir, "config"), { recursive: true }); };
	try {
		reset(); save("https://site.example");
		const done = run();
		assert.equal(done.code, "approved"); assert.equal(done.control_url, "https://site.example");
		// An expired code, another machine or two candidates leave the default service in place.
		for (const prepare of [
			() => save("https://site.example", { expires_ms: Date.now() - 1 }),
			() => save("https://site.example", { machine: "laptop" }),
			() => { save("https://site.example"); save("https://second.example"); },
		]) {
			reset(); prepare();
			assert.equal(run().control_url, "https://stringphone.app");
			assert.ok(!fs.readFileSync(log, "utf8").includes("private-one"));
		}
	} finally { f.clean(); }
});

test("logins and agents saved with a2a.exposed keep working after the default became stringphone.app", () => {
	const f = fixture(), log = path.join(f.dir, "log"), earlier = "https://a2a.exposed", current = "https://stringphone.app";
	const replies = {};
	for (const origin of [earlier, current]) {
		replies[`${origin}/api/v1/setup/capabilities`] = { status: 200, body: capabilities };
		replies[`${origin}/api/v1/tenants`] = { status: 200, body: { tenants: [] } };
		replies[`${origin}/api/v1/agents/example-agent/wake`] = { status: 200, body: { version: 3, preset: "generic", url: "" } };
	}
	const requests = (config, args) => {
		fs.writeFileSync(f.config, config, { mode: 0o600 }); fs.writeFileSync(log, "");
		const r = f.run([...args, "--json"], replies, { A2A_TEST_FETCH_LOG: log });
		return { r, calls: fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) };
	};
	const setup = origin => `HOSTED_SETUP_URL=${origin}\nHOSTED_SETUP_TOKEN=${grant}\n`;
	const agent = domain => `A2A_BASE_URL=https://example-agent.${domain}\nA2A_OWNER_TOKEN=${owner}\nHOSTED_AGENT_NAME=example-agent\n`;
	try {
		// Without anything saved, the default service answers.
		assert.ok(requests("", ["hosted", "capabilities"]).calls.every(c => c.url.startsWith(`${current}/`)));
		// A saved login stays on its own address.
		const list = requests(setup(earlier), ["hosted", "list"]);
		assert.equal(list.r.status, 0, list.r.stdout); assert.ok(list.calls.length && list.calls.every(c => c.url.startsWith(`${earlier}/`)));
		// Agents created through the default service may live under a2a.exposed. The owner token goes only there.
		for (const config of [agent("a2a.exposed"), agent("a2a.exposed") + `HOSTED_SETUP_URL=${current}\n`, agent("a2a.exposed") + setup(current)]) {
			const { r, calls } = requests(config, ["wake", "preview"]);
			assert.equal(r.status, 0, r.stdout);
			const sent = calls.filter(c => c.headers.authorization === `Bearer ${owner}`);
			assert.ok(sent.length); assert.ok(sent.every(c => c.url.startsWith(`${earlier}/`)));
		}
		// The other way round: a login still on a2a.exposed creates agents on stringphone.app.
		for (const config of [agent("stringphone.app"), agent("stringphone.app") + `HOSTED_SETUP_URL=${earlier}\n`, agent("stringphone.app") + setup(earlier)]) {
			const { r, calls } = requests(config, ["wake", "preview"]);
			assert.equal(r.status, 0, r.stdout);
			const sent = calls.filter(c => c.headers.authorization === `Bearer ${owner}`);
			assert.ok(sent.length); assert.ok(sent.every(c => c.url.startsWith(`${current}/`)));
		}
		// A full address selects one agent, and never borrows the token of its namesake on the other domain.
		replies[`${current}/api/v1/agents/example-agent.stringphone.app/wake`] = replies[`${current}/api/v1/agents/example-agent/wake`];
		const full = ["wake", "preview", "--agent", "example-agent.stringphone.app"];
		assert.ok(requests(agent("stringphone.app"), full).calls.some(c => c.headers.authorization === `Bearer ${owner}` && c.url.endsWith("/agents/example-agent.stringphone.app/wake")));
		assert.ok(requests(agent("a2a.exposed") + setup(current), full).calls.every(c => c.headers.authorization !== `Bearer ${owner}`));
		replies[`${current}/api/v1/agents/example-agent/wake`] = { status: 409, body: { error: "ambiguous_agent", message: owner } };
		const twin = requests(setup(current), ["status", "--agent", "example-agent"]).r;
		assert.equal(JSON.parse(twin.stdout).code, "ambiguous_agent"); assert.match(twin.stdout, /--agent NAME\.DOMAIN/); assert.ok(!twin.stdout.includes(owner));
		// Neither another service nor a look-alike domain gets the token.
		for (const [config, args] of [
			[agent("a2a.exposed"), ["wake", "preview", "--control-url", "https://other.example"]],
			[agent("other.example"), ["wake", "preview"]],
			[agent("sub.a2a.exposed"), ["wake", "preview"]],
		]) {
			const { r, calls } = requests(config, args);
			assert.equal(JSON.parse(r.stdout).code, "login_required"); assert.equal(calls.length, 0);
		}
	} finally { f.clean(); }
});

test("the command to repeat a login is safe to paste into a shell", () => {
	const f = fixture(), origin = "https://$(id).example.com", machine = "-it's a vm";
	const r = f.run(["login", "--control-url", origin, `--machine=${machine}`, "--scopes", "wake:write", "--no-wait", "--json"], {
		[`${origin}/api/v1/setup/capabilities`]: { status: 200, body: capabilities },
		[`${origin}/api/auth/device/code`]: { status: 200, body: { device_code: "private-one", user_code: "ABCD2345", verification_uri_complete: `${origin}/app/device?user_code=ABCD2345`, expires_in: 600, interval: 1 } },
		[`${origin}/api/auth/device/token`]: { status: 400, body: { error: "authorization_pending" } },
	}, { A2A_POLL_SCALE: "0.001" });
	try {
		assert.equal(r.status, 0, r.stderr + r.stdout);
		const command = JSON.parse(r.stdout).next.match(/ login (--control-url .*)$/)[1];
		const words = spawnSync("sh", ["-c", `printf '%s\\n' ${command}`], { encoding: "utf8" }).stdout.trimEnd().split("\n");
		assert.deepEqual(words, ["--control-url", origin, `--machine=${machine}`, "--scopes", "wake:write", "--no-wait", "--json"]);
	} finally { f.clean(); }
});

test("account sign-in refuses --no-wait instead of waiting", () => {
	const f = fixture(), log = path.join(f.dir, "log"); fs.writeFileSync(log, "");
	try {
		const r = f.run(["login", "--control-url", "https://control.example", "--no-wait"], {}, { A2A_TEST_FETCH_LOG: log });
		assert.equal(r.status, 1); assert.match(r.stderr, /--machine NAME and --scopes SCOPES/); assert.equal(fs.readFileSync(log, "utf8"), "");
	} finally { f.clean(); }
});

test("a denied, used or locally expired saved code is dropped", () => {
	const f = fixture(), file = pendingFile(f, "workstation", "wake:write"), log = path.join(f.dir, "log");
	const args = ["login", "--control-url", "https://control.example", "--machine", "workstation", "--scopes", "wake:write", "--no-wait", "--json"];
	const saved = { origin: "https://control.example", scope: "wake:write", machine: "workstation", device_code: "private-old", user_code: "ABCD2345", verification_uri_complete: "https://control.example/app/device?user_code=ABCD2345", interval: 1, expires_ms: Date.now() + 60_000 };
	const fresh = { "https://control.example/api/auth/device/code": { status: 200, body: { device_code: "private-new", user_code: "WXYZ6789", verification_uri_complete: "https://control.example/app/device?user_code=WXYZ6789", expires_in: 600, interval: 1 } } };
	const answer = (status, error) => ({ ...fresh, "https://control.example/api/auth/device/token": { status, body: { error } } });
	const run = (value, replies) => { fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 }); fs.writeFileSync(log, ""); return f.run(args, replies, { A2A_POLL_SCALE: "0.001", A2A_TEST_FETCH_LOG: log }); };
	try {
		const denied = run(saved, answer(400, "access_denied"));
		assert.equal(denied.status, 1); assert.match(denied.stdout, /"code":"login_failed","next":"sign-in was denied"/); assert.equal(fs.existsSync(file), false);
		for (const error of ["expired_token", "invalid_grant"]) {
			const r = run(saved, answer(400, error));
			assert.equal(JSON.parse(r.stdout).user_code, "WXYZ6789", error);
		}
		const expired = run({ ...saved, expires_ms: Date.now() - 1 }, answer(400, "authorization_pending"));
		assert.equal(JSON.parse(expired.stdout).user_code, "WXYZ6789");
		assert.ok(!fs.readFileSync(log, "utf8").includes("private-old"));
		// A temporary failure keeps the code for the next run.
		for (const [status, error] of [[503, "unavailable"], [429, "rate_limited"], [408, undefined], [400, owner]]) {
			const failed = run(saved, answer(status, error));
			assert.equal(failed.status, 1); assert.match(failed.stderr + failed.stdout, /continue with the same code/); assert.ok(!(failed.stderr + failed.stdout).includes(owner));
			assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).device_code, "private-old");
		}
		// The next run keeps the slower pace that the service asked for.
		const slowed = run(saved, answer(400, "slow_down"));
		assert.equal(JSON.parse(slowed.stdout).user_code, "ABCD2345");
		const kept = JSON.parse(fs.readFileSync(file, "utf8"));
		assert.equal(kept.interval, 6); assert.ok(kept.next_poll_ms > Date.now() + 3000);
		// An approved credential that cannot be saved never promises the same code.
		fs.mkdirSync(f.config);
		const unsaved = run(saved, { ...fresh, "https://control.example/api/auth/device/token": { status: 200, body: { access_token: grant, scope: "wake:write" } } });
		fs.rmdirSync(f.config);
		assert.equal(unsaved.status, 1); assert.match(unsaved.stdout, /its code is not saved.*config directory is writable/); assert.ok(!(unsaved.stdout + unsaved.stderr).includes(grant));
		// A tampered link is refused.
		assert.equal(run({ ...saved, verification_uri_complete: "https://other.example/app/device" }, answer(400, "authorization_pending")).status, 1);
	} finally { f.clean(); }
});

test("create lists first, atomically saves the owner token, and preserves other config", () => {
	const f = fixture(); f.save("UNRELATED=retained\n");
	try {
		const r = f.run(["hosted", "create", "--name", "sample-agent", "--json"], {
			"https://control.example/api/v1/tenants": { status: 201, body: { tenants: [], name: "sample-agent", base_url: "https://sample-agent.control.example", owner_token: owner } },
		});
		assert.equal(r.status, 0, r.stdout + r.stderr);
		const saved = parseEnv(fs.readFileSync(f.config, "utf8"));
		assert.equal(saved.A2A_OWNER_TOKEN, owner); assert.equal(saved.UNRELATED, "retained");
		assert.equal(fs.statSync(f.config).mode & 0o777, 0o600);
		assert.ok(!r.stdout.includes(owner) && !r.stderr.includes(owner));
		const created = JSON.parse(r.stdout);
		assert.match(created.next, /^Run wake request --agent sample-agent --url URL --preset P --json/);
		assert.match(created.next, /paste only the webhook key/); assert.doesNotMatch(created.next, /wake set/);
		const again = f.run(["hosted", "create", "--name", "another-agent", "--json"]);
		assert.equal(JSON.parse(again.stdout).code, "config_in_use");
		assert.equal(again.status, 1);
	} finally { f.clean(); }
});

test("hosted draft failures preserve codes and redact arbitrary service fields", () => {
	const f = fixture(); f.save("HOSTED_AGENT_NAME=sample-agent\n");
	try {
		const r = f.run(["wake", "test", "--agent", "sample-agent", "--url", "https://receiver.example/wake", "--preset", "hermes", "--json"], {
			"https://control.example/api/v1/agents/sample-agent/wake/test": { status: 200, body: { ok: false, code: "cloudflare-target-unsupported", message: owner, proof: grant, key: "do-not-print" } },
			"https://control.example/api/v1/agents/sample-agent/wake": { status: 200, body: { version: 7, preset: "generic", url: "" } },
		}, { WAKE_HMAC_SECRET: "signing-secret" });
		assert.equal(r.status, 1);
		assert.equal(JSON.parse(r.stdout).code, "cloudflare-target-unsupported");
		for (const secret of [owner, grant, "signing-secret", "do-not-print"]) assert.ok(!(r.stdout + r.stderr).includes(secret));
	} finally { f.clean(); }
});

test("hosted refusal of a key-based preset without its credential names the missing input", () => {
	const f = fixture(); f.save("HOSTED_AGENT_NAME=sample-agent\n");
	try {
		const r = f.run(["wake", "test", "--agent", "sample-agent", "--url", "https://receiver.example/wake", "--preset", "hermes", "--json"], {
			"https://control.example/api/v1/agents/sample-agent/wake/test": { status: 400, body: { error: "key", message: owner } },
			"https://control.example/api/v1/agents/sample-agent/wake": { status: 200, body: { version: 7, preset: "generic", url: "" } },
		});
		assert.equal(r.status, 1);
		const out = JSON.parse(r.stdout);
		assert.equal(out.code, "key");
		assert.match(out.next, /--key-file or --key-env.*--hmac-secret-file or --hmac-secret-env.*Saved settings were not changed/);
		assert.ok(!(r.stdout + r.stderr).includes(owner));
	} finally { f.clean(); }
});

test("protected secret file validation fails before a test or save", () => {
	const f = fixture(); f.save(); const secretFile = path.join(f.dir, "key"); fs.writeFileSync(secretFile, "secret", { mode: 0o644 });
	try {
		const r = f.run(["wake", "set", "--agent", "sample-agent", "--url", "https://receiver.example/wake", "--key-file", secretFile, "--json"], {
			"https://control.example/api/v1/agents/sample-agent/wake": { status: 200, body: { version: 1, preset: "generic" } },
		});
		assert.equal(r.status, 1); assert.equal(JSON.parse(r.stdout).code, "secret_file");
	} finally { f.clean(); }
});

test("hosted draft failures give fixed layer guidance without retries, saves or credential disclosure", () => {
	const cases = [
		["transport-socket", /socket transport.*route compatibility.*local checks/],
		["cloudflare-target-unsupported", /cannot deliver.*supported public HTTPS route, polling.*do not create another tunnel/],
		["dns", /resolve.*public DNS/],
  ["tunnel_down", /Start or restart cloudflared/],
  ["imported-route-mismatch", /URL differs from the imported route/],
		["dns-missing", /resolve.*public DNS/],
		["tls", /TLS.*certificate.*verification enabled/],
		["access-401", /Access refused.*service token and policy.*without disabling/],
		["access-403", /Access refused.*service token and policy.*without disabling/],
		["unexpected-private-detail", /Check the receiver, credentials and draft/],
	];
	for (const [code, guidance] of cases) {
		for (const sub of ["test", "set"]) {
			const f = fixture(); f.save("HOSTED_AGENT_NAME=sample-agent\n");
			try {
				const before = fs.readFileSync(f.config, "utf8"), log = path.join(f.dir, "requests");
				const endpoint = "https://control.example/api/v1/agents/sample-agent/wake";
				const r = f.run(["wake", sub, "--agent", "sample-agent", "--url", "https://receiver.example/private-path", "--preset", "openclaw-wake", "--key-env", "FIXTURE_KEY", "--json"], {
					"https://control.example/api/v1/setup/capabilities": { status: 200, body: { ...capabilities, wake: { ...capabilities.wake, presets: ["openclaw-wake"] } } },
					[endpoint]: { status: 200, body: { version: 7, preset: "generic", url: "", ok: false, saved: false, code, message: owner, proof: grant } },
					[`${endpoint}/test`]: { status: 200, body: { ok: false, code, message: owner, proof: grant } },
				}, { FIXTURE_KEY: "dummy-hook-secret", A2A_TEST_FETCH_LOG: log });
				assert.equal(r.status, 1, r.stdout + r.stderr);
				const result = JSON.parse(r.stdout);
				assert.equal(result.ok, false); assert.equal(result.saved, false);
				assert.equal(result.code, code === "unexpected-private-detail" ? "failed" : code);
				assert.match(result.next, /^Saved settings were not changed\./);
				assert.match(result.next, guidance);
				for (const secret of [owner, grant, "dummy-hook-secret", "private-path", "unexpected-private-detail"]) assert.ok(!(r.stdout + r.stderr).includes(secret));
				assert.equal(fs.readFileSync(f.config, "utf8"), before);
				const calls = fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
				assert.equal(calls.filter(call => call.method !== "GET").length, 1);
				assert.equal(calls.at(-1).method, sub === "test" ? "POST" : "PUT");
			} finally { f.clean(); }
		}
	}
});

test("cross-origin setup override never sends the saved owner credential", () => {
	const f = fixture(); f.save(`HOSTED_AGENT_NAME=sample-agent\nA2A_BASE_URL=https://sample-agent.control.example\nA2A_OWNER_TOKEN=${owner}\n`);
	try {
		const r = f.run(["wake", "preview", "--control-url", "https://other.example", "--json"]);
		assert.equal(r.status, 1); assert.equal(JSON.parse(r.stdout).code, "login_required");
	} finally { f.clean(); }
});


test("prepare stores a mode-600 single-use reference, set consumes it without raw secret arguments", () => {
 const f=fixture();f.save("HOSTED_AGENT_NAME=sample-agent\n");
 const ref="a2awr_"+"b".repeat(64), target=path.join(f.dir,"reference"), state={status:200,body:{version:1,preset:"hermes",url:"https://receiver.example/wake"}};
 const routes={
  "https://control.example/api/v1/setup/capabilities":{status:200,body:{...capabilities,wake:{...capabilities.wake,secret_reference:true}}},
  "https://control.example/api/v1/agents/sample-agent/wake/reference":{status:200,body:{reference:ref,expires_in:600}},
  "https://control.example/api/v1/agents/sample-agent/wake":state,
 };
 try {
  const args=["wake","prepare","--agent","sample-agent","--url","https://receiver.example/wake","--preset","hermes","--hmac-secret-env","FIXTURE_SIGNING","--reference-file",target,"--json"];
  const r=f.run(args,routes,{FIXTURE_SIGNING:"dummy-signing-secret"});assert.equal(r.status,0,r.stdout+r.stderr);assert.equal(JSON.parse(r.stdout).code,"prepared");assert.equal(fs.readFileSync(target,"utf8").trim(),ref);assert.equal(fs.statSync(target).mode&0o777,0o600);
  assert.ok(!(r.stdout+r.stderr).includes(ref));assert.ok(!(r.stdout+r.stderr).includes("dummy-signing-secret"));
  const again=f.run(args,routes,{FIXTURE_SIGNING:"dummy-signing-secret"});assert.equal(again.status,1);assert.equal(fs.readFileSync(target,"utf8").trim(),ref);
  const log=path.join(f.dir,"requests");
  const saved=f.run(["wake","set","--agent","sample-agent","--reference-file",target,"--json"],{"https://control.example/api/v1/agents/sample-agent/wake":{status:200,body:{version:1,ok:true,saved:true}}},{A2A_TEST_FETCH_LOG:log});
  assert.equal(saved.status,0,saved.stdout+saved.stderr);assert.equal(JSON.parse(saved.stdout).saved,true);assert.ok(!(saved.stdout+saved.stderr).includes(ref));
  const calls=fs.readFileSync(log,"utf8").trim().split("\n").map(JSON.parse);const body=JSON.parse(calls.find(c=>c.method==="PUT").body);assert.deepEqual(body,{version:1,secretReference:ref});
 } finally {f.clean();}
});


test("an agent owner token retains the direct test-and-save path when references require a setup grant", () => {
 const f=fixture();fs.writeFileSync(f.config,`A2A_BASE_URL=https://sample-agent.control.example\nA2A_OWNER_TOKEN=${owner}\n`,{mode:0o600});
 try {
  const log=path.join(f.dir,"requests");
  const result=f.run(["wake","set","--agent","sample-agent","--url","https://receiver.example/wake","--preset","generic","--control-url","https://control.example","--json"],{
   "https://control.example/api/v1/setup/capabilities":{status:200,body:{...capabilities,wake:{...capabilities.wake,secret_reference:true}}},
   "https://control.example/api/v1/agents/sample-agent/wake":{status:200,body:{version:1,ok:true,saved:true}},
  },{A2A_TEST_FETCH_LOG:log});
  assert.equal(result.status,0,result.stdout+result.stderr);
  const calls=fs.readFileSync(log,"utf8").trim().split("\n").map(JSON.parse);assert.equal(calls.some(c=>c.url.endsWith("/reference")),false);assert.equal(JSON.parse(calls.find(c=>c.method==="PUT").body).preset,"generic");
  assert.ok(!(result.stdout+result.stderr).includes(owner));
 }finally{f.clean();}
});

test("partial setup or deployment environment overrides cannot borrow saved owner credentials", () => {
 const f=fixture();f.save(`HOSTED_AGENT_NAME=sample-agent\nA2A_BASE_URL=https://sample-agent.control.example\nA2A_OWNER_TOKEN=${owner}\n`);
 try {
  for (const env of [{HOSTED_SETUP_URL:"https://other.example"},{A2A_BASE_URL:"https://sample-agent.other.example",HOSTED_SETUP_URL:"https://other.example"},{A2A_OWNER_TOKEN:owner,HOSTED_SETUP_URL:"https://other.example"}]) {
   const log=path.join(f.dir,"requests");
   const r=f.run(["wake","preview","--json"],{}, {...env,A2A_TEST_FETCH_LOG:log});
   assert.equal(r.status,1,r.stdout+r.stderr);assert.equal(JSON.parse(r.stdout).code,"login_required");
   assert.equal(fs.existsSync(log),false,"must refuse before any authenticated fetch");
  }
 }finally{f.clean();}
});

test("human-readable listings and previews include the requested results", () => {
 const f=fixture();f.save("HOSTED_AGENT_NAME=sample-agent\n");
 try {
  const caps=f.run(["hosted","capabilities"]);assert.equal(caps.status,0,caps.stderr);assert.match(caps.stdout,/scopes:[\s\S]*wake:write/);assert.match(caps.stdout,/presets:[\s\S]*hermes/);
  const list=f.run(["hosted","list"],{"https://control.example/api/v1/tenants":{status:200,body:{tenants:[{name:"sample-agent",status:"active"}]}}});assert.equal(list.status,0,list.stderr);assert.match(list.stdout,/agents:[\s\S]*sample-agent[\s\S]*active/);
  const preview=f.run(["wake","preview","--agent","sample-agent"],{"https://control.example/api/v1/agents/sample-agent/wake":{status:200,body:{version:7,preset:"hermes",url:"https://receiver.example/wake"}}});assert.equal(preview.status,0,preview.stderr);assert.match(preview.stdout,/version: 7/);assert.match(preview.stdout,/preset: "hermes"/);assert.match(preview.stdout,/configured: true/);
  for (const r of [caps,list,preview]) assert.ok(!(r.stdout+r.stderr).includes(grant));
 }finally{f.clean();}
});


test("saved owner token handles wake preview/test after setup grant revocation, without retrying a write", () => {
 const f=fixture();f.save(`HOSTED_AGENT_NAME=sample-agent\nA2A_BASE_URL=https://sample-agent.control.example\nA2A_OWNER_TOKEN=${owner}\n`);
 try {
  for (const command of ["preview","test"]) {
   const log=path.join(f.dir,command+".requests");
   const r=f.run(["wake",command,"--agent","sample-agent","--json"],{
    "https://control.example/api/v1/agents/sample-agent/wake":{status:200,body:{version:2,preset:"generic",url:"https://receiver.example/private-key?token=sensitive",keyHeader:"Authorization",ok:true,code:"204"}},
   },{A2A_TEST_FETCH_LOG:log});
   assert.equal(r.status,0,r.stdout+r.stderr);
   const calls=fs.readFileSync(log,"utf8").trim().split("\n").map(JSON.parse).filter(c=>c.headers.authorization);
   assert.ok(calls.length>0); assert.ok(calls.every(c=>c.headers.authorization===`Bearer ${owner}`));
   if(command==="preview") { assert.equal(JSON.parse(r.stdout).url,"https://receiver.example/…"); assert.equal(JSON.parse(r.stdout).key_header,"Authorization"); }
   for(const secret of [owner,grant,"private-key","sensitive"]) assert.ok(!(r.stdout+r.stderr).includes(secret));
  }
 }finally{f.clean();}
});

test("a refused reference gives fixed prepare guidance without reflecting server text", () => {
 const f=fixture();f.save("HOSTED_AGENT_NAME=sample-agent\n");
 const reference=path.join(f.dir,"reference");fs.writeFileSync(reference,"a2awr_"+"b".repeat(64),{mode:0o600});
 try {
  const r=f.run(["wake","set","--agent","sample-agent","--reference-file",reference,"--json"],{
   "https://control.example/api/v1/agents/sample-agent/wake":{status:400,body:{error:"invalid_reference",message:owner}},
  });
  assert.equal(r.status,1); assert.match(JSON.parse(r.stdout).next,/already used.*wake prepare/); assert.ok(!r.stdout.includes(owner));
 }finally{f.clean();}
});


test("hosted preview reports each preset's effective header without changing saved header inputs", () => {
 const f=fixture();f.save("HOSTED_AGENT_NAME=sample-agent\n");
 try {
  for (const [preset,keyHeader,expected] of [["generic","","Authorization"],["generic","X-Hook-Key","X-Hook-Key"],["openclaw-agent","X-Ignored","Authorization"],["grok-bot","","Authorization"],["claude-code","","Authorization"],["hermes","",""],["openbot","",""],["mausbot","X-Ignored","Authorization"]]) {
   const r=f.run(["wake","preview","--agent","sample-agent","--json"],{"https://control.example/api/v1/agents/sample-agent/wake":{status:200,body:{version:1,preset,keyHeader,url:"https://receiver.example/wake"}}});
   assert.equal(r.status,0,r.stdout+r.stderr); assert.equal(JSON.parse(r.stdout).key_header,expected,preset);
  }
 }finally{f.clean();}
});

test("empty and malformed references explain preparation before any network request", () => {
 const f = fixture(); f.save();
 try {
  const file = path.join(f.dir, "reference");
  for (const value of ["", "\n", "not-a-reference", "a2awr_" + "b".repeat(63), "private\u0000reference"]) {
   fs.writeFileSync(file, value, { mode: 0o600 });
   for (const source of [["--reference-file", file], ["--reference-env", "TEST_WAKE_REFERENCE"]]) {
    const log = path.join(f.dir, "requests");
    const r = f.run(["wake", "set", "--agent", "sample-agent", ...source, "--json"], {}, { TEST_WAKE_REFERENCE: value.includes("\u0000") ? "invalid" : value, A2A_TEST_FETCH_LOG: log });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    const result = JSON.parse(r.stdout);
    assert.equal(result.code, "invalid_reference");
    assert.match(result.next, /wake prepare --agent NAME/);
    assert.match(result.next, /new --reference-file/);
    assert.equal(fs.existsSync(log), false, "invalid local references must not contact the service");
   }
  }
 } finally { f.clean(); }
});

test("selected hosted status uses only GET, redacts destination secrets and leaves config intact", () => {
 const f = fixture(); f.save("HOSTED_AGENT_NAME=different-agent\n");
 try {
  const before = fs.readFileSync(f.config, "utf8");
  const log = path.join(f.dir, "requests");
  const replies = { "https://control.example/api/v1/agents/sample-agent/wake": { status: 200, body: { version: 8, preset: "hermes", url: "https://receiver.example/private-token?key=secret", history: [{ machine: "do-not-print" }] } } };
  const r = f.run(["status", "--agent", "sample-agent", "--json"], replies, { A2A_TEST_FETCH_LOG: log });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const result = JSON.parse(r.stdout);
  assert.equal(result.code, "status"); assert.equal(result.agent, "sample-agent");
  assert.equal(result.configured, true); assert.equal(result.version, 8);
  assert.equal(result.preset, "hermes"); assert.equal(result.url, "https://receiver.example/…");
  assert.doesNotMatch(r.stdout + r.stderr, /private-token|key=secret|do-not-print|a2asg_/);
  assert.equal(fs.readFileSync(f.config, "utf8"), before);
  const calls = fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(calls.map(({ url, method }) => ({ url, method })), [{ url: "https://control.example/api/v1/agents/sample-agent/wake", method: "GET" }]);
  const text = f.run(["status", "--agent", "sample-agent"], replies);
  assert.equal(text.status, 0); assert.match(text.stdout, /agent: "sample-agent"/);
 } finally { f.clean(); }
});

test("selected status refuses foreign owner credentials and preserves service refusal exit codes", () => {
 const f = fixture();
 fs.writeFileSync(f.config, `A2A_BASE_URL=https://other-agent.control.example\nA2A_OWNER_TOKEN=${owner}\n`, { mode: 0o600 });
 try {
  const log = path.join(f.dir, "requests");
  const r = f.run(["status", "--agent", "sample-agent", "--control-url", "https://control.example", "--json"], {}, { A2A_TEST_FETCH_LOG: log });
  assert.equal(r.status, 1); assert.equal(JSON.parse(r.stdout).code, "login_required");
  assert.equal(fs.existsSync(log), false);
  f.save();
  for (const json of [[], ["--json"]]) {
   const denied = f.run(["status", "--agent", "sample-agent", ...json], { "https://control.example/api/v1/agents/sample-agent/wake": { status: 403, body: { error: "insufficient_scope", message: owner } } });
   assert.equal(denied.status, 1); assert.match(denied.stdout, /insufficient_scope/);
   assert.ok(!denied.stdout.includes(owner));
  }
 } finally { f.clean(); }
});

test("selected status accepts only an explicit valid agent and supports its saved owner", () => {
 const f = fixture();
 fs.writeFileSync(f.config, `A2A_BASE_URL=https://sample-agent.control.example\nA2A_OWNER_TOKEN=${owner}\n`, { mode: 0o600 });
 try {
  const log = path.join(f.dir, "requests");
  for (const args of [["--agent", ""], ["--agent", "BAD"], ["--control-url", "https://control.example"]]) {
   const invalid = f.run(["status", ...args, "--json"], {}, { A2A_TEST_FETCH_LOG: log });
   assert.equal(invalid.status, 1); assert.equal(JSON.parse(invalid.stdout).code, "agent");
   assert.match(JSON.parse(invalid.stdout).next, /hosted list --json/);
   assert.equal(fs.existsSync(log), false);
  }
  const r = f.run(["status", "--agent", "sample-agent", "--control-url", "https://control.example", "--json"], { "https://control.example/api/v1/agents/sample-agent/wake": { status: 200, body: { version: 3, preset: "generic", url: "" } } }, { A2A_TEST_FETCH_LOG: log });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).configured, false);
  assert.match(JSON.parse(r.stdout).next, /polling/);
  assert.equal(JSON.parse(fs.readFileSync(log, "utf8").trim()).headers.authorization, `Bearer ${owner}`);
  assert.ok(!(r.stdout + r.stderr).includes(owner));
 } finally { f.clean(); }
});

test('hosted removal requires an explicit listed version before any network request',()=>{
 const f=fixture();f.save();
 try{
  for(const args of [[],['--version=-1'],['--version','1.5'],['--version','1','--url','https://receiver.example/hook']]){
   const log=path.join(f.dir,'requests');
   const result=f.run(['wake','remove','--agent','sample-agent',...args,'--json'],{}, {A2A_TEST_FETCH_LOG:log});
   assert.equal(result.status,1,result.stdout+result.stderr);assert.match(JSON.parse(result.stdout).next,/wake preview/);assert.equal(fs.existsSync(log),false);
  }
 }finally{f.clean();}
});
test('hosted status and wake preview point a relay agent to relay wake status',()=>{
 const f=fixture();f.save();
 try{
  for(const args of [['status'],['wake','preview']]){
   const result=f.run([...args,'--agent','sample-agent','--json'],{'https://control.example/api/v1/agents/sample-agent/wake':{status:409,body:{error:'relay_browser_required',message:'Manage relay wakes in the owner browser.'}}});
   assert.equal(result.status,1,result.stdout+result.stderr);const out=JSON.parse(result.stdout);assert.equal(out.code,'relay_browser_required');assert.match(out.next,/relay wake status --agent NAME --json/);
  }
 }finally{f.clean();}
});
test('hosted remove and unset send only the selected version and show safe JSON outcomes',()=>{
 const f=fixture();f.save();
 try{
  for(const [sub,body] of [['remove',{ok:true,removed:true,already_removed:false,version:8}],['unset',{ok:true,removed:false,already_removed:true,version:7}]]){
   const log=path.join(f.dir,sub);
   // Stub chooses by HTTP method through a test-only preload.
   const preload=path.join(f.dir,'remove-fetch.mjs');
   fs.writeFileSync(preload,`import fs from 'node:fs';globalThis.fetch=async(url,init={})=>{fs.appendFileSync(process.env.REMOVE_LOG,JSON.stringify({url,method:init.method,body:init.body})+'\\n');return Response.json(String(url).endsWith('/capabilities')?{scopes:['wake:write'],wake:{presets:['generic'],removal:true}}:init.method==='DELETE'?${JSON.stringify({...body,token:grant,secret:owner})}:{version:7,url:'https://receiver.example/hook'});};`);
   const result=spawnSync(process.execPath,['--import',preload,path.join(root,'bin/a2a-exposed.mjs'),'wake',sub,'--agent','sample-agent','--version','7','--json'],{encoding:'utf8',env:{...f.env,REMOVE_LOG:log}});
   assert.equal(result.status,0,result.stdout+result.stderr);const outcome=JSON.parse(result.stdout);assert.equal(outcome.code,sub==='remove'?'removed':'already_removed');assert.doesNotMatch(result.stdout,/a2asg_|a2aot_|receiver/);
   const calls=fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);assert.deepEqual(calls.map(c=>c.method),['GET','GET','DELETE']);assert.deepEqual(JSON.parse(calls[2].body),{version:7});
  }
  const log=path.join(f.dir,'stale');
  const stale=f.run(['wake','remove','--agent','sample-agent','--version','6','--json'],{'https://control.example/api/v1/agents/sample-agent/wake':{status:200,body:{version:7}}},{A2A_TEST_FETCH_LOG:log});assert.equal(stale.status,1);assert.equal(JSON.parse(stale.stdout).code,'conflict');assert.equal(fs.readFileSync(log,'utf8').trim().split('\n').length,1);
 }finally{f.clean();}
});
test('removal preparation uploads clear only and protects the single-use reference',()=>{
 const f=fixture();f.save();
 try{
  const file=path.join(f.dir,'reference'), log=path.join(f.dir,'requests'),reference='a2awr_'+'d'.repeat(64);
  const result=f.run(['wake','prepare','--agent','sample-agent','--clear','--version','7','--reference-file',file,'--json'],{
   'https://control.example/api/v1/setup/capabilities':{status:200,body:{...capabilities,wake:{...capabilities.wake,removal:true,secret_reference:true}}},
   'https://control.example/api/v1/agents/sample-agent/wake':{status:200,body:{version:7,url:'https://receiver.example/hook'}},
   'https://control.example/api/v1/agents/sample-agent/wake/reference':{status:200,body:{reference,version:7,clear:true}},
  },{A2A_TEST_FETCH_LOG:log});
  assert.equal(result.status,0,result.stdout+result.stderr);assert.equal(fs.statSync(file).mode&0o777,0o600);assert.equal(fs.readFileSync(file,'utf8').trim(),reference);assert.ok(!result.stdout.includes(reference));
  const calls=fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);assert.deepEqual(JSON.parse(calls.at(-1).body),{version:7,clear:true});
 }finally{f.clean();}
});

test('name preflight is anonymous, read-only and returns only supplied-name availability',()=>{
 const f=fixture();f.save();
 try{
  const log=path.join(f.dir,'names');
  const r=f.run(['hosted','names','--name','Windmill','--json'],{
   'https://control.example/api/v1/setup/capabilities':{status:200,body:{...capabilities,preflight:true}},
   'https://control.example/api/v1/setup/name?name=windmill':{status:200,body:{name:'windmill',available:true,reason:'available',owner_token:owner}},
  },{A2A_TEST_FETCH_LOG:log});
  assert.equal(r.status,0,r.stdout+r.stderr);assert.equal(JSON.parse(r.stdout).available,true);assert.doesNotMatch(r.stdout,/a2asg_|a2aot_/);
  const calls=fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);assert.ok(calls.every(c=>c.method==='GET'&&!c.headers.authorization));
  const badlog=path.join(f.dir,'invalid');
  for(const args of [[],['--name','bad name'],['--name','-wrong']]){
   const invalid=f.run(['hosted','names',...args,'--json'],{}, {A2A_TEST_FETCH_LOG:badlog});assert.equal(invalid.status,1);assert.equal(fs.existsSync(badlog),false);
  }
 }finally{f.clean();}
});
test('capacity preflight validates numbers, strips unexpected fields and leaves configuration intact',()=>{
 const f=fixture();f.save();
 try{
  const before=fs.readFileSync(f.config,'utf8'),log=path.join(f.dir,'capacity');
  const replies={
   'https://control.example/api/v1/setup/capabilities':{status:200,body:{...capabilities,preflight:true}},
   'https://control.example/api/v1/setup/capacity':{status:200,body:{limit:3,used:1,remaining:2,can_create:true,owner_token:owner,other_agents:['private-agent']}},
  };
  const r=f.run(['hosted','capacity','--json'],replies,{A2A_TEST_FETCH_LOG:log});assert.equal(r.status,0,r.stdout+r.stderr);const data=JSON.parse(r.stdout);assert.equal(data.remaining,2);assert.doesNotMatch(r.stdout,/a2aot_|private-agent/);assert.equal(fs.readFileSync(f.config,'utf8'),before);
  const calls=fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);assert.ok(calls.every(c=>c.method==='GET'));assert.equal(calls[1].headers.authorization,`Bearer ${grant}`);
  replies['https://control.example/api/v1/setup/capacity'].body.remaining=99;
  const invalid=f.run(['hosted','capacity','--json'],replies);assert.equal(invalid.status,1);assert.equal(JSON.parse(invalid.stdout).code,'invalid_response');
 }finally{f.clean();}
});
test('create preflights advertised names and capacity before any POST',()=>{
 for(const scenario of ['taken','limit']){
  const f=fixture();f.save();
  try{
   const log=path.join(f.dir,'requests');
   const r=f.run(['hosted','create','--name','windmill','--json'],{
    'https://control.example/api/v1/setup/capabilities':{status:200,body:{...capabilities,preflight:true}},
    'https://control.example/api/v1/setup/name?name=windmill':{status:200,body:{name:'windmill',available:scenario!=='taken',reason:scenario==='taken'?'taken':'available'}},
    'https://control.example/api/v1/setup/capacity':{status:200,body:{limit:1,used:1,remaining:0,can_create:false}},
   },{A2A_TEST_FETCH_LOG:log});
   assert.equal(r.status,1,r.stdout+r.stderr);assert.equal(JSON.parse(r.stdout).code,scenario);
   if(scenario==='limit')assertLimitRecovery(JSON.parse(r.stdout).next,/no agent was created/);
   assert.ok(fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse).every(c=>c.method==='GET'));
  }finally{f.clean();}
 }
});

function assertLimitRecovery(next,lead){
 assert.match(next,lead);
 assert.match(next,/This CLI cannot delete agents\./);
 assert.match(next,/open https:\/\/control\.example\/app, select an unused hosted agent and choose Delete this agent/);
 assert.match(next,/Plan limits are at https:\/\/control\.example\/pricing\./);
 assert.match(next,/Run hosted capacity --json again before hosted create/);
 assert.doesNotMatch(next,/hosted (delete|remove)|upgrade/i);
}

test('agent-limit results name the dashboard Agents page and plans without a CLI delete command',()=>{
 const f=fixture();f.save();
 try{
  const full=f.run(['hosted','capacity','--json'],{
   'https://control.example/api/v1/setup/capabilities':{status:200,body:{...capabilities,preflight:true}},
   'https://control.example/api/v1/setup/capacity':{status:200,body:{limit:2,used:2,remaining:0,can_create:false}},
  });
  assert.equal(full.status,0,full.stdout+full.stderr);const room=JSON.parse(full.stdout);
  assert.equal(room.can_create,false);assertLimitRecovery(room.next,/^The account has no room for another hosted agent\./);
  const log=path.join(f.dir,'requests');
  const refused=f.run(['hosted','create','--name','windmill','--json'],{
   'https://control.example/api/v1/tenants':{status:403,body:{error:'limit',message:owner}},
  },{A2A_TEST_FETCH_LOG:log});
  assert.equal(refused.status,1,refused.stdout+refused.stderr);const result=JSON.parse(refused.stdout);
  assert.equal(result.code,'limit');assertLimitRecovery(result.next,/^The account is at its hosted agent limit, so no agent was created\./);
  assert.ok(!(refused.stdout+refused.stderr).includes(owner));
  const plain=f.run(['hosted','create','--name','windmill'],{
   'https://control.example/api/v1/tenants':{status:403,body:{error:'limit'}},
  });
  assert.equal(plain.status,1);assert.match(plain.stdout+plain.stderr,/control\.example\/app[\s\S]*control\.example\/pricing/);
 }finally{f.clean();}
});

test("hosted upstream requires explicit versions, protects secret inputs, and prints only known results", () => {
 const f=fixture();f.save("HOSTED_AGENT_NAME=sample-agent\n");
 const base="https://control.example/api/v1/agents/sample-agent/upstream",log=path.join(f.dir,"upstream-log");
 const replies={"https://control.example/api/v1/setup/capabilities":{status:200,body:{...capabilities,upstream:{configuration:true,verify:true}}},[base]:{byHeader:{"content-type":{status:200,body:{ok:true,saved:true,removed:true,version:8,token:owner}}},default:{status:200,body:{version:7,configured:true,url:"private-secret",token:owner}}}};
 try {
  const preview=f.run(["hosted","upstream","preview","--agent","sample-agent","--json"],replies);assert.equal(preview.status,0,preview.stdout+preview.stderr);assert.equal(JSON.parse(preview.stdout).version,7);assert.ok(!preview.stdout.includes("private-secret"));
  for(const args of [["set","--url","https://agent.example.net/a2a"],["clear"],["verify"],["clear","--version","6"],["set","--version","7","--url","https://127.0.0.1/a2a"],["clear","--version","7","--url","https://agent.example.net/a2a"]]) {
   fs.writeFileSync(log,"");const r=f.run(["hosted","upstream",...args,"--agent","sample-agent","--json"],replies,{A2A_TEST_FETCH_LOG:log});assert.equal(r.status,1,r.stdout+r.stderr);assert.ok(fs.readFileSync(log,"utf8").trim().split("\n").filter(Boolean).map(JSON.parse).every(c=>c.method==='GET'));
  }
  const missing=f.run(['hosted','upstream','clear','--agent','sample-agent','--json'],{'https://control.example/api/v1/setup/capabilities':{status:0}});assert.equal(JSON.parse(missing.stdout).code,'version');
  const tokenFile=path.join(f.dir,"bearer");fs.writeFileSync(tokenFile,"fixture-bearer\n",{mode:0o600});
  fs.writeFileSync(log,"");
  const result=f.run(["hosted","upstream","set","--agent","sample-agent","--url","https://agent.example.net/a2a","--version","7","--upstream-token-file",tokenFile,"--access-client-id-env","FIXTURE_ACCESS_ID","--access-client-secret-env","FIXTURE_ACCESS_SECRET","--json"],replies,{A2A_TEST_FETCH_LOG:log,FIXTURE_ACCESS_ID:"fixture-id",FIXTURE_ACCESS_SECRET:"fixture-access"});
  assert.equal(result.status,0,result.stdout+result.stderr);assert.equal(JSON.parse(result.stdout).code,"saved");
  const calls=fs.readFileSync(log,"utf8").trim().split("\n").map(JSON.parse),save=calls.find(c=>c.method==='PUT');assert.ok(save);
  const body=JSON.parse(save.body);assert.equal(body.version,7);assert.equal(body.token,'fixture-bearer');assert.equal(body.accessClientSecret,'fixture-access');
  for(const value of ['fixture-bearer','fixture-id','fixture-access',owner,grant]) assert.ok(!(result.stdout+result.stderr).includes(value));
  const verified=f.run(['hosted','upstream','verify','--agent','sample-agent','--version','7','--json'],{...replies,[base+'/verify']:{status:200,body:{ok:false,reason:'access_rejected',detail:owner}}});assert.equal(verified.status,1);assert.equal(JSON.parse(verified.stdout).code,'access_rejected');assert.ok(!verified.stdout.includes(owner));
  const malformed=f.run(['hosted','upstream','verify','--agent','sample-agent','--version','7','--json'],{...replies,[base+'/verify']:{status:200,body:{ok:true,reason:'not-a-known-reason'}}});assert.equal(malformed.status,1);assert.equal(JSON.parse(malformed.stdout).code,'unexpected_response');
  const clear=f.run(['hosted','upstream','clear','--agent','sample-agent','--version','7','--json'],replies);assert.equal(clear.status,0);assert.equal(JSON.parse(clear.stdout).code,'removed');
  fs.chmodSync(tokenFile,0o644);
  const bad=f.run(['hosted','upstream','set','--agent','sample-agent','--url','https://agent.example.net/a2a','--version','7','--upstream-token-file',tokenFile,'--json'],replies);assert.equal(bad.status,1);assert.equal(JSON.parse(bad.stdout).code,'secret_file');
 } finally {f.clean();}
});


test("two-entry hosted config supports Grok preview, set and test without setup grant or explicit agent", () => {
 const f = fixture();
 try {
  for (const source of ["saved", "environment"]) {
   const config = `A2A_BASE_URL=https://example-agent.a2a.exposed\nA2A_OWNER_TOKEN=${owner}\n`;
   fs.writeFileSync(f.config, source === "saved" ? config : "", { mode: 0o600 });
   const credentials = source === "environment" ? { A2A_BASE_URL: "https://example-agent.a2a.exposed", A2A_OWNER_TOKEN: owner } : {};
   for (const command of ["preview", "set", "test"]) {
    const log = path.join(f.dir, `${source}-${command}.requests`);
    const r = f.run(["wake", command, ...(command === "set" ? ["--preset", "grok-bot"] : []), ...(command === "preview" ? [] : ["--key-env", "WAKE_WEBHOOK_KEY"]), "--json"], {
     "https://a2a.exposed/api/v1/setup/capabilities": { status: 200, body: { ...capabilities, wake: { presets: ["grok-bot"], secret_reference: true } } },
     "https://a2a.exposed/api/v1/agents/example-agent/wake": { status: 200, body: { version: 3, preset: "grok-bot", url: "https://receiver.example/private-hook?key=hidden-query", ok: true, saved: true, code: "204" } },
    }, { ...credentials, WAKE_WEBHOOK_URL: "https://receiver.example/private-hook?key=hidden-query", WAKE_WEBHOOK_KEY: "hidden-wake-key", A2A_TEST_FETCH_LOG: log });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const calls = fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
    const authenticated = calls.filter(c => c.headers.authorization);
    assert.ok(authenticated.length > 0);
    assert.ok(authenticated.every(c => c.headers.authorization === `Bearer ${owner}` && c.url.startsWith("https://a2a.exposed/api/v1/agents/example-agent/wake")));
    assert.ok(calls.every(c => !/reference|tenants/.test(c.url)));
    const writes = calls.filter(c => c.method !== "GET");
    assert.deepEqual(writes.map(c => c.method), command === "preview" ? [] : [command === "set" ? "PUT" : "POST"]);
    if (writes.length) {
     const draft = JSON.parse(writes[0].body);
     assert.equal(draft.version, 3); assert.equal(draft.preset, "grok-bot"); assert.equal(draft.key, "hidden-wake-key");
    }
    for (const secret of [owner, "private-hook", "hidden-query", "hidden-wake-key"]) assert.ok(!(r.stdout + r.stderr).includes(secret));
    assert.equal(fs.readFileSync(f.config, "utf8"), source === "saved" ? config : "");
    assert.equal(fs.existsSync(path.join(path.dirname(f.config), "worker")), false);
   }
  }
 } finally { f.clean(); }
});

test("hosted wake failures give hosted recovery and never write or reflect service secrets", () => {
 const f = fixture();
 fs.writeFileSync(f.config, `A2A_BASE_URL=https://example-agent.a2a.exposed\nA2A_OWNER_TOKEN=${owner}\n`, { mode: 0o600 });
 try {
  for (const [status, body] of [[200, { version: 1 }], [401, { error: "invalid_grant", message: owner }], [403, { error: "insufficient_scope", message: owner }], [404, { error: "not_found", message: owner }], [404, "<html>Not found</html>"]]) {
   for (const command of ["set", "test"]) {
    const log = path.join(f.dir, `${status}-${typeof body}-${command}.requests`);
    const r = f.run(["wake", command, "--json"], {
     "https://a2a.exposed/api/v1/agents/example-agent/wake": { status, body },
    }, { A2A_TEST_FETCH_LOG: log });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    const result = JSON.parse(r.stdout);
    assert.equal(result.code, status === 200 ? "wake_unconfigured" : status === 401 ? "invalid_grant" : status === 403 ? "insufficient_scope" : `http_${status}`);
    assert.match(result.next, /dashboard Wake settings or hosted MCP set_wake/);
    assert.doesNotMatch(r.stdout + r.stderr, /no saved deployment|run init|Worker.*wake set/);
    assert.ok(!(r.stdout + r.stderr).includes(owner));
    const calls = fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
    assert.ok(calls.every(c => c.method === "GET"));
   }
  }
  const log = path.join(f.dir, "different-agent.requests");
  const r = f.run(["wake", "set", "--agent", "another-agent", "--json"], {}, { A2A_TEST_FETCH_LOG: log });
  assert.equal(r.status, 1); assert.equal(JSON.parse(r.stdout).code, "login_required");
  assert.equal(fs.existsSync(log), false);
 } finally { f.clean(); }
});

test("verified-import recovery only accepts the exact selected-agent path and performs no retry", () => {
 const expectedPath = '/app/agents/sample-agent/secure-link?import=1';
 const cases = [
  [{code:'verified-import',path:expectedPath}, true],
  [{code:'verified-import',path:'/app/agents/sample-agent.stringphone.app/secure-link?import=1'}, true],
  [{code:'verified-import',path:'/app/agents/sample-agentx.stringphone.app/secure-link?import=1'}, false],
  [{code:'verified-import',path:'https://evil.example'+expectedPath}, false],
  [{code:'verified-import',path:'//evil.example'+expectedPath}, false],
  [{code:'verified-import',path:'/app/agents/another-agent/secure-link?import=1'}, false],
  [{code:'verified-import',path:expectedPath+'&secret=private-response'}, false],
  [{code:'verified-import',path:expectedPath+'#private-response'}, false],
  [{code:'unknown',path:expectedPath}, false],
  [undefined,false],
 ];
 for (const [recovery,accepted] of cases) for (const sub of ['test','set']) {
  const f=fixture();f.save('HOSTED_AGENT_NAME=sample-agent\n');
  try {
   const log=path.join(f.dir,'requests'), before=fs.readFileSync(f.config,'utf8');
   const endpoint='https://control.example/api/v1/agents/sample-agent/wake';
   const refusal={ok:false,saved:false,code:'cloudflare-target-unsupported',recovery,message:'private-response',proof:grant};
   const r=f.run(['wake',sub,'--agent','sample-agent','--url','https://receiver.example/private-hook','--preset','hermes','--json'],{
    [endpoint]:{status:200,body:sub==='set'?{version:7,...refusal}:{version:7}},
    [endpoint+'/test']:{status:200,body:refusal},
   },{WAKE_HMAC_SECRET:'private-hmac',A2A_TEST_FETCH_LOG:log});
   assert.equal(r.status,1,r.stdout+r.stderr);
   const result=JSON.parse(r.stdout);assert.equal(result.saved,false);
   if(accepted){
    assert.equal(result.recovery_url,'https://control.example'+recovery.path);
    assert.match(result.next,/Import or manage your existing tunnel/);
    assert.match(result.next,/connect Cloudflare, check the exact route and confirm the Access service-token secret rotation \(the old secret stops working\)\. Then send one authenticated test wake and save\./);
    assert.match(result.next,/Saved settings were not changed/);
    assert.match(result.next,/Keep Access and webhook authentication enabled; no import or retry was performed/);
   }
   else {assert.equal(result.recovery_url,undefined);assert.match(result.next,/supported public HTTPS route, polling/);}
   for(const hidden of ['evil.example','another-agent','private-response','private-hmac',grant,'private-hook']) assert.equal((r.stdout+r.stderr).includes(hidden),false);
   assert.equal(fs.readFileSync(f.config,'utf8'),before);
   const calls=fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);
   assert.equal(calls.filter(c=>c.method!=='GET').length,1);
  } finally {f.clean();}
 }
});

test('capabilities exposes only a strict boolean verified-import switch', () => {
 for (const value of [true,false,undefined,'true']) {
  const f=fixture();f.save();
  try {
   const r=f.run(['hosted','capabilities','--json'],{'https://control.example/api/v1/setup/capabilities':{status:200,body:{...capabilities,wake:{...capabilities.wake,verified_import:value}}}});
   assert.equal(r.status,0,r.stdout+r.stderr);assert.equal(JSON.parse(r.stdout).verified_import,value===true);
  } finally {f.clean();}
 }
});

test('hosted relay file test/save validates explicit choices and never renders secrets or receipts', () => {
 const f=fixture();f.save('HOSTED_AGENT_NAME=sample-agent\n');
 const endpoint='https://control.example/api/v1/agents/sample-agent/wake/relay';
 const receipt='a2arr_'+'c'.repeat(64), signing='fixture-signing-secret-do-not-print';
 const file=path.join(f.dir,'relay.receipt'), hmac=path.join(f.dir,'hmac');fs.writeFileSync(hmac,signing,{mode:0o600});
 const replies={'https://control.example/api/v1/setup/capabilities':{status:200,body:{...capabilities,wake:{...capabilities.wake,relay:true}}},[endpoint]:{status:200,body:{ok:true,protocolVersion:1,version:7,transport:'webhook',preset:'generic',connector:{connectorId:'default',generation:2,connected:true},token:owner}},[endpoint+'/test']:{status:200,body:{ok:true,version:7,expires_in:300,secretReference:receipt,secret:signing}}};
 const args=['relay','wake','test','--agent','sample-agent','--config-version','7','--generation','2','--connector-id','default','--preset','hermes','--hmac-secret-file',hmac,'--receipt-file',file,'--json'];
 try {
  const status=f.run(['relay','wake','status','--agent','sample-agent','--json'],replies);assert.equal(status.status,0,status.stdout+status.stderr);assert.equal(JSON.parse(status.stdout).connector.generation,2);assert.ok(!status.stdout.includes(owner));
  const log=path.join(f.dir,'relay.log');const tested=f.run(args,replies,{A2A_TEST_FETCH_LOG:log,WAKE_WEBHOOK_KEY:'ambient-key-must-not-send',WAKE_HMAC_SECRET:'ambient-hmac-must-not-send'});assert.equal(tested.status,0,tested.stdout+tested.stderr);
  assert.equal(fs.statSync(file).mode&0o777,0o600);assert.equal(fs.readFileSync(file,'utf8').trim(),receipt);
  for(const value of [receipt,signing,owner,grant]) assert.ok(!(tested.stdout+tested.stderr).includes(value));
  const calls=fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);const body=JSON.parse(calls.at(-1).body);assert.deepEqual(body,{version:7,generation:2,connectorId:'default',preset:'hermes',keyHeader:'',key:'',hmacSecret:signing});
  assert.equal(f.run(args,replies).status,1);assert.equal(fs.readFileSync(file,'utf8').trim(),receipt);
  const failedFile=path.join(f.dir,'failed-receipt');
  const refused=f.run(args.map(x=>x===file?failedFile:x),{...replies,[endpoint+'/test']:{status:409,body:{ok:false,code:'local_http',localStatus:401,secret:signing}}});
  assert.equal(refused.status,1);assert.equal(JSON.parse(refused.stdout).code,'local_http');assert.equal(JSON.parse(refused.stdout).localStatus,401);assert.equal(fs.existsSync(failedFile),false);assert.ok(!refused.stdout.includes(signing));assert.match(JSON.parse(refused.stdout).next,/relay wake status/);
  const save=['relay','wake','save','--agent','sample-agent','--config-version','7','--receipt-file',file,'--json'];
  const missing=f.run(save,replies);assert.equal(missing.status,1);assert.equal(JSON.parse(missing.stdout).code,'confirmation');
  const saved=f.run([...save,'--confirm'],{...replies,[endpoint]:{status:200,body:{ok:true,saved:true,version:8,secretReference:receipt}}});assert.equal(saved.status,0,saved.stdout);assert.equal(JSON.parse(saved.stdout).code,'saved');assert.ok(!saved.stdout.includes(receipt));
  fs.chmodSync(file,0o644);assert.equal(JSON.parse(f.run([...save,'--confirm'],replies).stdout).code,'receipt_file');fs.chmodSync(file,0o600);
  const link=path.join(f.dir,'receipt-link');fs.symlinkSync(file,link);assert.equal(JSON.parse(f.run([...save.map(x=>x===file?link:x),'--confirm'],replies).stdout).ok,false);
  for (const pair of [['--config-version','7'],['--generation','2'],['--connector-id','default'],['--preset','hermes']]) {
   const invalid=args.filter((value,index)=>index!==args.indexOf(pair[0])&&index!==args.indexOf(pair[0])+1);assert.equal(f.run(invalid,replies).status,1);
  }
 } finally { f.clean(); }
});

test('hosted relay removal and MCP removal receipt are distinct from connector revoke', () => {
 const f=fixture();f.save('HOSTED_AGENT_NAME=sample-agent\n');const endpoint='https://control.example/api/v1/agents/sample-agent/wake/relay';
 const replies={'https://control.example/api/v1/setup/capabilities':{status:200,body:{...capabilities,wake:{...capabilities.wake,relay:true}}},[endpoint]:{status:200,body:{ok:true,removed:true,version:8}},[endpoint+'/reference']:{status:200,body:{ok:true,secretReference:'a2arr_'+'e'.repeat(64),expires_in:300,version:7,clear:true}}};
 try {
  const result=f.run(['relay','wake','remove','--agent','sample-agent','--config-version','7','--confirm','--json'],replies);assert.equal(result.status,0,result.stdout);assert.match(JSON.parse(result.stdout).next,/Revoke.*separately/);
  const file=path.join(f.dir,'removal-receipt');const prepared=f.run(['relay','wake','prepare','--clear','--confirm','--agent','sample-agent','--config-version','7','--receipt-file',file,'--json'],replies);assert.equal(prepared.status,0,prepared.stdout);assert.match(fs.readFileSync(file,'utf8'),/^a2arr_/);assert.ok(!prepared.stdout.includes('a2arr_'));
  const unsupported=f.run(['relay','wake','status','--agent','sample-agent','--json']);assert.equal(unsupported.status,1);assert.equal(JSON.parse(unsupported.stdout).code,'unsupported');
 } finally { f.clean(); }
});

test("hosted wake drafts read only explicitly selected secret sources", () => {
 const endpoint = "https://control.example/api/v1/agents/sample-agent/wake";
 for (const sub of ["prepare", "test", "set"]) {
  for (const source of ["none", "env", "file"]) {
   const f = fixture(); f.save("HOSTED_AGENT_NAME=sample-agent\n");
   try {
    const log = path.join(f.dir, "requests"), signingFile = path.join(f.dir, "signing");
    fs.writeFileSync(signingFile, "file-signing", { mode: 0o600 });
    const args = ["wake", sub, "--agent", "sample-agent", "--url", "https://receiver.example/wake", "--preset", "generic", "--json"];
    if (sub === "prepare") args.push("--reference-file", path.join(f.dir, "reference"));
    if (source === "env") args.push("--key-env", "WAKE_WEBHOOK_KEY", "--hmac-secret-env", "WAKE_HMAC_SECRET");
    if (source === "file") args.push("--hmac-secret-file", signingFile);
    const result = f.run(args, {
     "https://control.example/api/v1/setup/capabilities": { status: 200, body: { ...capabilities, wake: { ...capabilities.wake, secret_reference: sub === "prepare" } } },
     [endpoint]: { status: 200, body: { version: 7, ok: true, saved: true } },
     [endpoint + "/test"]: { status: 200, body: { ok: true } },
     [endpoint + "/reference"]: { status: 200, body: { reference: "a2awr_" + "d".repeat(64) } },
    }, { A2A_TEST_FETCH_LOG: log, WAKE_WEBHOOK_KEY: "ambient-key", WAKE_HMAC_SECRET: "ambient-signing", WAKE_ACCESS_CLIENT_ID: "ambient-id", WAKE_ACCESS_CLIENT_SECRET: "ambient-access" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const calls = fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
    const writes = calls.filter(call => call.method !== "GET");
    assert.equal(writes.length, 1);
    const body = JSON.parse(writes[0].body);
    assert.equal(body.key, source === "env" ? "ambient-key" : "");
    assert.equal(body.hmacSecret, source === "env" ? "ambient-signing" : source === "file" ? "file-signing" : "");
    assert.equal(Object.hasOwn(body, "accessClientId"), false);
    assert.equal(Object.hasOwn(body, "accessClientSecret"), false);
    for (const hidden of ["ambient-key", "ambient-signing", "ambient-id", "ambient-access", "file-signing"]) assert.ok(!(result.stdout + result.stderr).includes(hidden));
   } finally { f.clean(); }
  }
 }
});

test("hosted wake explicit environment sources fail promptly when missing or ambiguous", () => {
 const f = fixture(); f.save("HOSTED_AGENT_NAME=sample-agent\n");
 try {
  for (const flags of [["--key-env", "MISSING_FIXTURE_KEY"], ["--hmac-secret-env", "MISSING_FIXTURE_HMAC"], ["--key-env", "FIXTURE_KEY", "--key-file", "unused"]]) {
   const log = path.join(f.dir, "requests"); fs.writeFileSync(log, "");
   const result = f.run(["wake", "test", "--agent", "sample-agent", "--url", "https://receiver.example/wake", "--preset", "generic", "--json", ...flags], {
    "https://control.example/api/v1/agents/sample-agent/wake": { status: 200, body: { version: 7 } },
   }, { A2A_TEST_FETCH_LOG: log, FIXTURE_KEY: "fixture-key" });
   assert.equal(result.status, 1);
   assert.ok(["secret_input", "secret_source"].includes(JSON.parse(result.stdout).code));
   assert.equal(fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse).filter(call => call.method !== "GET").length, 0);
  }
 } finally { f.clean(); }
});

test("hosted creation scope and config-directory errors name the explicit recovery", () => {
 const f = fixture();
 try {
  const missing = f.run(["hosted", "create", "--name", "sample-agent", "--json"]);
  assert.equal(JSON.parse(missing.stdout).code, "login_required");
  assert.match(JSON.parse(missing.stdout).next, /same --config-dir DIR/);
  f.save();
  const refused = f.run(["hosted", "create", "--name", "sample-agent", "--json"], {
   "https://control.example/api/v1/tenants": { status: 403, body: { error: "insufficient_scope", message: owner } },
  });
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stdout).code, "insufficient_scope");
  assert.match(JSON.parse(refused.stdout).next, /login --machine NAME --scopes "agents:create agents:owner-token"/);
  assert.ok(!(refused.stdout + refused.stderr).includes(owner));
 } finally { f.clean(); }
});

test("hosted upstream verify reports a cleared address without sending a probe", () => {
 const f = fixture(); f.save();
 try {
  const log = path.join(f.dir, "requests");
  const result = f.run(["hosted", "upstream", "verify", "--agent", "sample-agent", "--version", "7", "--json"], {
   "https://control.example/api/v1/setup/capabilities": { status: 200, body: { ...capabilities, upstream: { configuration: true, verify: true } } },
   "https://control.example/api/v1/agents/sample-agent/upstream": { status: 200, body: { version: 7, configured: false } },
  }, { A2A_TEST_FETCH_LOG: log });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).code, "not_configured");
  assert.match(JSON.parse(result.stdout).next, /hosted upstream set/);
  assert.equal(fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse).filter(call => call.method !== "GET").length, 0);
 } finally { f.clean(); }
});

// Obsolete options must fail before discovery, secret reads, or any provider call.
test("hosted wake rejects obsolete Access inputs before network with actionable guidance", () => {
 const f = fixture(); f.save("HOSTED_AGENT_NAME=sample-agent\n");
 try {
  for (const command of [["wake","test"],["wake","prepare"],["wake","set"]]) {
   for (const kind of ["id", "secret"]) for (const source of ["file", "env"]) {
    const log=path.join(f.dir,"obsolete-requests"); fs.writeFileSync(log,"");
    const result=f.run([...command,"--agent","sample-agent","--access-client-"+kind+"-"+source,"nonexistent-source","--json"],{}, {A2A_TEST_FETCH_LOG:log});
    assert.equal(result.status,1,result.stdout+result.stderr);
    assert.equal(JSON.parse(result.stdout).code,"access_options_removed");
    assert.match(JSON.parse(result.stdout).next,/hosted capabilities --json.*Import your existing tunnel.*Create secure link/);
    assert.equal(fs.readFileSync(log,"utf8"),"");
   }
  }
 } finally { f.clean(); }
});

test('wake request sends no secret and prints the confirm link with owner next steps', () => {
 const f = fixture(); f.save();
 try {
  const log = path.join(f.dir, 'requests'), link = 'https://control.example/app/mcp/confirm/' + 'c'.repeat(32);
  const replies = {
   'https://control.example/api/v1/setup/capabilities': { status: 200, body: { ...capabilities, wake: { ...capabilities.wake, presets: ['grok-bot', 'generic', 'hermes'], browser_confirm: true } } },
   'https://control.example/api/v1/agents/sample-agent/wake': { status: 200, body: { version: 4, url: '' } },
   'https://control.example/api/v1/agents/sample-agent/wake/confirm': { status: 200, body: { ok: true, code: 'confirm', saved: false, confirm_url: link, expires_in: 600, version: 4, token: grant } },
  };
  const r = f.run(['wake', 'request', '--agent', 'sample-agent', '--url', 'https://receiver.example/grok/hook', '--preset', 'grok-bot', '--json'], replies, { A2A_TEST_FETCH_LOG: log, WAKE_WEBHOOK_KEY: 'ambient-key-must-not-leave' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const result = JSON.parse(r.stdout);
  assert.equal(result.ok, true); assert.equal(result.code, 'confirm'); assert.equal(result.saved, false); assert.equal(result.confirm_url, link); assert.equal(result.version, 4);
  assert.match(result.next, /copy only the webhook key/); assert.match(result.next, /not the URL/); assert.match(result.next, /Never ask for the webhook key in chat/); assert.ok(result.next.includes(link));
  assert.ok(!r.stdout.includes(grant));
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  const posted = calls.find(call => call.url.endsWith('/wake/confirm'));
  assert.deepEqual(JSON.parse(posted.body), { version: 4, url: 'https://receiver.example/grok/hook', preset: 'grok-bot' });
  assert.ok(!fs.readFileSync(log, 'utf8').includes('ambient-key-must-not-leave'));
  const text = f.run(['wake', 'request', '--agent', 'sample-agent', '--url', 'https://receiver.example/grok/hook', '--preset', 'hermes'], replies);
  assert.equal(text.status, 0, text.stdout + text.stderr); assert.match(text.stdout, /^confirm: Send the owner this link/); assert.match(text.stdout, /copy only the signing secret/);
 } finally { f.clean(); }
});

test('wake request refuses secrets, owner tokens, unsupported services and foreign links before saving anything', () => {
 const f = fixture();
 try {
  const log = path.join(f.dir, 'requests');
  const caps = { status: 200, body: { ...capabilities, wake: { ...capabilities.wake, presets: ['grok-bot'], browser_confirm: true } } };
  const base = ['wake', 'request', '--agent', 'sample-agent', '--url', 'https://receiver.example/hook', '--preset', 'grok-bot', '--json'];
  f.save();
  for (const extra of [['--key-env', 'WAKE_WEBHOOK_KEY'], ['--key-stdin'], ['--hmac-secret-env', 'X'], ['--reference-file', path.join(f.dir, 'r')]]) {
   const r = f.run([...base, ...extra], { 'https://control.example/api/v1/setup/capabilities': caps }, { A2A_TEST_FETCH_LOG: log });
   assert.equal(r.status, 1); assert.equal(JSON.parse(r.stdout).code, 'secret_inputs');
  }
  assert.equal(fs.existsSync(log), false, 'no request is sent when a secret option is passed');
  for (const [args, code] of [[['wake', 'request', '--agent', 'sample-agent', '--preset', 'grok-bot', '--json'], 'url'], [['wake', 'request', '--agent', 'sample-agent', '--url', 'http://receiver.example/hook', '--preset', 'grok-bot', '--json'], 'url'], [['wake', 'request', '--agent', 'sample-agent', '--url', 'https://receiver.example/hook', '--json'], 'preset']]) {
   const r = f.run(args, { 'https://control.example/api/v1/setup/capabilities': caps }); assert.equal(r.status, 1); assert.equal(JSON.parse(r.stdout).code, code);
  }
  const unsupported = f.run(base, {}); assert.equal(unsupported.status, 1); assert.equal(JSON.parse(unsupported.stdout).code, 'unsupported');
  const foreign = f.run(base, {
   'https://control.example/api/v1/setup/capabilities': caps,
   'https://control.example/api/v1/agents/sample-agent/wake': { status: 200, body: { version: 1 } },
   'https://control.example/api/v1/agents/sample-agent/wake/confirm': { status: 200, body: { ok: true, confirm_url: 'https://evil.example/app/mcp/confirm/' + 'c'.repeat(32) } },
  });
  assert.equal(foreign.status, 1); assert.equal(JSON.parse(foreign.stdout).code, 'invalid_response'); assert.ok(!foreign.stdout.includes('evil.example'));
  fs.writeFileSync(f.config, `A2A_BASE_URL=https://sample-agent.control.example\nA2A_OWNER_TOKEN=${owner}\n`, { mode: 0o600 });
  const byOwner = f.run([...base, '--control-url', 'https://control.example'], { 'https://control.example/api/v1/setup/capabilities': caps });
  assert.equal(byOwner.status, 1); assert.equal(JSON.parse(byOwner.stdout).code, 'login_required'); assert.ok(!byOwner.stdout.includes(owner));
 } finally { f.clean(); }
});

test("wake preview refuses draft flags instead of ignoring them, before any request (#461)", () => {
	const f = fixture(); f.save("HOSTED_AGENT_NAME=sample-agent\n");
	try {
		for (const extra of [["--url", "https://example.com/hooks/wake"], ["--preset", "generic"], ["--version", "3"]]) {
			const log = path.join(f.dir, `preview-${extra[0].slice(2)}`);
			const r = f.run(["wake", "preview", "--agent", "sample-agent", ...extra, "--json"], {}, { A2A_TEST_FETCH_LOG: log });
			assert.equal(r.status, 1, r.stdout + r.stderr);
			const out = JSON.parse(r.stdout);
			assert.equal(out.code, "usage");
			assert.match(out.next || out.message, /reads the saved settings only[\s\S]*wake test --agent NAME --url URL --preset P/);
			assert.equal(fs.existsSync(log) && fs.readFileSync(log, "utf8").trim() !== "", false, "nothing was requested");
		}
	} finally { f.clean(); }
});

test("a hosted config refuses init --rotate-owner-token and points to the dashboard or MCP (#461)", () => {
	const f = fixture(); f.save(`HOSTED_AGENT_NAME=sample-agent\nA2A_BASE_URL=https://sample-agent.control.example\nA2A_OWNER_TOKEN=${owner}\n`);
	try {
		const before = fs.readFileSync(f.config, "utf8");
		const r = f.run(["init", "--rotate-owner-token"]);
		assert.notEqual(r.status, 0);
		assert.match(r.stderr, /hosted config[\s\S]*dashboard \(agent settings, Advanced\)[\s\S]*rotate_owner_token[\s\S]*Nothing was changed/);
		assert.equal(fs.readFileSync(f.config, "utf8"), before);
		assert.ok(!(r.stdout + r.stderr).includes(owner));
	} finally { f.clean(); }
});

test("a resumed code waits for its next allowed poll", async () => {
	const now = Date.now(), waits = [], saves = [];
	const stored = { origin: "https://control.example", scope: "wake:write", machine: "workstation", device_code: "private-old", user_code: "ABCD2345", verification_uri_complete: "https://control.example/app/device?user_code=ABCD2345", interval: 10, expires_ms: now + 60_000, next_poll_ms: now + 8000 };
	const result = await deviceLogin({
		controlUrl: stored.origin, scope: stored.scope, machine: stored.machine, wait: false, write: () => {},
		pending: { load: () => stored, save: (value) => saves.push({ ...value }) }, sleep: async (ms) => { waits.push(ms); },
		fetchImpl: async () => Response.json({ error: "authorization_pending" }, { status: 400 }),
	});
	assert.equal(result.pending, true); assert.equal(waits.length, 1); assert.ok(waits[0] > 6000 && waits[0] <= 8000);
	assert.ok(saves.at(-1).next_poll_ms >= now + 10_000);
});
