import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { launchdPlist, serviceName, systemdUnit } from "../lib/relay-service.mjs";

const module = new URL("../lib/relay-service.mjs", import.meta.url).href;
const URL_ = "wss://agent.example.com/relay/connect", LOCAL = "http://127.0.0.1:18789/hooks/wake", NAME = "a2a-exposed-relay-agent.example.com";

/** HOME with stubs for the service managers and npm. The stubs record their arguments and keep "running" in a file. */
function machine(t, { linger = "no", session = true, starts = true } = {}) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "relay service $x %n ")), bin = path.join(home, "bin"), log = path.join(home, "calls");
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	fs.mkdirSync(bin);
	const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> "$HOME/calls"\n${body}\n`, { mode: 0o755 });
	stub("systemctl", `case "$2" in show-environment) exit ${session ? 0 : 1};; restart) ${starts ? 'touch "$HOME/up"' : ":"};; disable) rm -f "$HOME/up";; is-active) if [ -f "$HOME/up" ]; then echo active; else echo inactive; exit 3; fi;; esac`);
	stub("loginctl", `echo ${linger}`);
	stub("launchctl", `case "$1" in bootstrap) touch "$HOME/up";; bootout) rm -f "$HOME/up";; print) [ -f "$HOME/up" ] && echo "	state = running" || exit 113;; esac`);
	stub("npm", 'mkdir -p "$3/node_modules/a2a-exposed/bin" && touch "$3/node_modules/a2a-exposed/bin/a2a-exposed.mjs"');
	const token = path.join(home, "relay.token"); fs.writeFileSync(token, `a2ar_${"x".repeat(43)}\n`, { mode: 0o600 });
	const env = { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, A2A_CONFIG_DIR: path.join(home, "cfg"), DO_NOT_TRACK: "1" };
	const call = (action, options, platform = "linux", cli) => {
		const r = spawnSync(process.execPath, ["--input-type=module", "-e", `import { relayService as s } from ${JSON.stringify(module)}; try { await s(${JSON.stringify(action)}, ${JSON.stringify({ json: true, ...options })}, ${JSON.stringify({ platform, settleMs: 0, ...(cli ? { cli } : {}) })}); } catch (e) { console.error(e.message); process.exit(1); }`], { env, encoding: "utf8" });
		return { code: r.status, err: r.stderr, data: r.stdout ? JSON.parse(r.stdout) : null };
	};
	return { home, token, call, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "") };
}

test("systemd: install, list and uninstall", { skip: process.platform === "win32" }, (t) => {
	const m = machine(t), install = { "token-file": m.token, "local-url": LOCAL, url: URL_ };
	const r = m.call("install", install);
	assert.equal(r.code, 0, r.err);
	assert.equal(r.data.installed, NAME); assert.equal(r.data.startsAt, "login");
	const file = path.join(m.home, ".config/systemd/user", `${NAME}.service`), unit = fs.readFileSync(file, "utf8");
	assert.equal(r.data.file, file);
	assert.match(unit, /^Restart=on-abnormal$/m);
	assert.ok(unit.includes(`"--url" "${URL_}" "--local-url" "${LOCAL}" "--token-file" "`));
	assert.ok(unit.includes("$$x %%n"), "systemd variables and specifiers in a path are escaped");
	assert.doesNotMatch(unit, /a2ar_/);
	assert.match(m.calls(), new RegExp(`daemon-reload\\nsystemctl --user enable ${NAME}.service\\nsystemctl --user restart`));
	assert.doesNotMatch(m.calls(), /^npm/m, "a checkout or a global install is used in place");
	const [row] = m.call("status", {}).data.services;
	assert.deepEqual([row.name, row.running, row.url, row.localUrl, row.tokenFile], [NAME, true, URL_, LOCAL, m.token]);
	assert.match(m.call("uninstall", { name: "other" }).err, /relay service status --json/);
	assert.equal(m.call("uninstall", { name: NAME }).code, 0);
	assert.equal(fs.existsSync(file), false); assert.ok(fs.existsSync(m.token));
	assert.deepEqual(m.call("status", {}).data.services, []);
});

test("an npx run installs its own copy of this version, and removes it with the last service", { skip: process.platform === "win32" }, (t) => {
	const m = machine(t, { linger: "yes" });
	const r = m.call("install", { "token-file": m.token, "local-url": LOCAL, url: URL_ }, "linux", "/root/.npm/_npx/abc/node_modules/a2a-exposed/bin/a2a-exposed.mjs");
	assert.equal(r.code, 0, r.err); assert.equal(r.data.startsAt, "boot");
	const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	assert.ok(m.calls().includes(`--ignore-scripts --omit=dev a2a-exposed@${version}`));
	const unit = fs.readFileSync(r.data.file, "utf8");
	assert.ok(unit.includes(`relay-service/${version}/node_modules/a2a-exposed/bin/a2a-exposed.mjs`)); assert.doesNotMatch(unit, /_npx/);
	m.call("uninstall", { name: NAME });
	assert.equal(fs.existsSync(path.join(m.home, ".local/share/a2a-exposed/relay-service")), false);
});

test("launchd: install, list and uninstall", { skip: process.platform === "win32" }, (t) => {
	const m = machine(t);
	const r = m.call("install", { "token-file": m.token, "local-url": LOCAL, url: URL_ }, "darwin");
	assert.equal(r.code, 0, r.err);
	const plist = fs.readFileSync(path.join(m.home, "Library/LaunchAgents", `${NAME}.plist`), "utf8");
	assert.match(plist, /<key>KeepAlive<\/key><dict><key>Crashed<\/key><true\/>/); assert.doesNotMatch(plist, /a2ar_/);
	assert.match(m.calls(), /launchctl bootstrap gui\/\d+ /);
	assert.equal(m.call("status", {}, "darwin").data.services[0].running, true);
	assert.equal(m.call("uninstall", { name: NAME }, "darwin").code, 0);
	assert.deepEqual(m.call("status", {}, "darwin").data.services, []);
});

for (const [platform, dir] of [["linux", ".config/systemd/user"], ["darwin", "Library/LaunchAgents"]]) {
	test(`${platform}: similar addresses get their own service, and one address keeps its own`, { skip: process.platform === "win32" }, (t) => {
		const m = machine(t), other = "http://127.0.0.1:9000/hooks/wake";
		const urls = ["wss://agent-test.example.com/relay/connect", "wss://agent.test.example.com/relay/connect"];
		const install = (url, local) => { const r = m.call("install", { "token-file": m.token, "local-url": local, url }, platform); assert.equal(r.code, 0, r.err); return r.data; };
		const first = install(urls[0], LOCAL), second = install(urls[1], LOCAL);
		assert.notEqual(first.installed, second.installed); assert.notEqual(first.file, second.file);
		assert.equal(path.dirname(first.file), path.join(m.home, dir));
		assert.equal(install(urls[0], other).file, first.file, "the same address is replaced");
		const listed = () => m.call("status", {}, platform).data.services.map((s) => [s.name, s.url, s.localUrl]);
		assert.deepEqual(listed(), [[first.installed, urls[0], other], [second.installed, urls[1], LOCAL]]);
		assert.equal(m.call("uninstall", { name: first.installed }, platform).code, 0);
		assert.deepEqual(listed(), [[second.installed, urls[1], LOCAL]]);
	});
}

test("a service name never stands for two hosts", () => {
	const hosts = ["a-b.example.com", "a.b.example.com", "a_b.example.com", "a_2db.example.com", "localhost:87", "localhost_87", "localhost_3a87", "[::1]:87"];
	const names = hosts.map((host) => serviceName(`wss://${host}/relay/connect`));
	assert.equal(new Set(names).size, hosts.length);
	for (const name of names) assert.match(name, /^[a-z0-9._-]+$/);
	assert.equal(serviceName("wss://Agent.Example.com/relay/connect"), NAME);
});

test("install fails clearly", { skip: process.platform === "win32" }, (t) => {
	const ok = machine(t), install = { "token-file": ok.token, "local-url": LOCAL, url: URL_ };
	assert.match(ok.call("install", { ...install, "local-url": "http://192.0.2.1/x" }).err, /loopback/);
	assert.match(ok.call("install", { url: URL_ }).err, /requires --token-file and --local-url/);
	assert.match(ok.call("install", install, "win32").err, /own task scheduler/);
	fs.chmodSync(ok.token, 0o644); assert.match(ok.call("install", install).err, /mode-600/);
	const none = machine(t, { session: false });
	assert.match(none.call("install", { ...install, "token-file": none.token }).err, /no systemd user session/);
	const dies = machine(t, { starts: false });
	assert.match(dies.call("install", { ...install, "token-file": dies.token }).err, /stopped right after it started/);
});

test("service files quote every value", () => {
	const info = { url: URL_, localUrl: LOCAL, tokenFile: "/a --b/t", version: "1" };
	assert.ok(systemdUnit(["/a b/no\"de", "$HOME", "%h"], info).includes(String.raw`ExecStart="/a b/no\"de" "$$HOME" "%%h"`));
	const plist = launchdPlist(["a&b<c>"], info, "n", "/l");
	assert.ok(plist.includes("<string>a&amp;b&lt;c&gt;</string>")); assert.doesNotMatch(plist.match(/<!-- (.*) -->/)[1], /--/);
});
