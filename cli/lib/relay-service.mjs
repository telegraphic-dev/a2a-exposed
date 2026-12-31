// `relay service`: run `relay run` as a user service (systemd on Linux, launchd on macOS), so wakes come back after a
// restart without an open terminal. The service file holds paths and URLs only, never the credential.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { CliError } from "./a2a.mjs";
import { baseUrl } from "./commands.mjs";
import { localDestination, protectedToken, relayEndpoint } from "./relay.mjs";
import { pathNode, sameExecutable } from "./runtime.mjs";

const PREFIX = "a2a-exposed-relay-";
const MARK = "a2a-exposed relay service ";
const CLI = fileURLToPath(new URL("../bin/a2a-exposed.mjs", import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const DOCS = "https://github.com/telegraphic-dev/a2a-exposed/blob/main/docs/wake-relay.md#run-it-as-a-background-service";

const run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 180000, env: serviceEnv() });
/** `systemctl --user` needs the runtime directory, which a non-login shell (sudo, ssh command, agent) may not set. */
function serviceEnv() {
	const dir = process.getuid ? `/run/user/${process.getuid()}` : "";
	return process.platform === "linux" && !process.env.XDG_RUNTIME_DIR && fs.existsSync(dir) ? { ...process.env, XDG_RUNTIME_DIR: dir } : process.env;
}
const attempt = (cmd, args) => { try { return run(cmd, args); } catch { return null; } };

/** systemd: quote every word, and escape its specifiers and variables. */
const unitWord = (v) => `"${v.replace(/[\\"]/g, "\\$&").replaceAll("%", "%%").replaceAll("$", "$$$$")}"`;
const xml = (v) => v.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Restart only after a crash. A clean stop means a person has to act: the credential was revoked or replaced. */
export function systemdUnit(argv, info) {
	return `# ${MARK}${JSON.stringify(info)}
[Unit]
Description=A2A wake relay for ${new URL(info.url).host}

[Service]
ExecStart=${argv.map(unitWord).join(" ")}
Restart=on-abnormal
RestartSec=5
Environment=DO_NOT_TRACK=1

[Install]
WantedBy=default.target
`;
}

export function launchdPlist(argv, info, name, log) {
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- ${MARK}${JSON.stringify(info).replaceAll("--", "-\\u002d")} -->
<plist version="1.0">
<dict>
	<key>Label</key><string>${xml(name)}</string>
	<key>ProgramArguments</key>
	<array>
${argv.map((v) => `\t\t<string>${xml(v)}</string>`).join("\n")}
	</array>
	<key>EnvironmentVariables</key><dict><key>DO_NOT_TRACK</key><string>1</string></dict>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><dict><key>Crashed</key><true/></dict>
	<key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
}

const systemd = {
	manager: "systemd",
	dir: () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "systemd", "user"),
	file: (name) => `${name}.service`,
	content: (argv, info) => systemdUnit(argv, info),
	logs: (name) => `journalctl --user -u ${name}`,
	check() {
		if (attempt("systemctl", ["--user", "show-environment"]) === null) throw new CliError(`no systemd user session on this machine; keep \`relay run\` going with your own process supervisor (${DOCS})`);
	},
	start(name) {
		run("systemctl", ["--user", "daemon-reload"]);
		run("systemctl", ["--user", "enable", `${name}.service`]);
		run("systemctl", ["--user", "restart", `${name}.service`]);
	},
	stop(name) { attempt("systemctl", ["--user", "disable", "--now", `${name}.service`]); },
	removed() { attempt("systemctl", ["--user", "daemon-reload"]); },
	running: (name) => attempt("systemctl", ["--user", "is-active", `${name}.service`])?.trim() === "active",
	startsAt: () => attempt("loginctl", ["show-user", os.userInfo().username, "--property=Linger", "--value"])?.trim() === "yes" ? "boot" : "login",
	bootHint: "It starts when you log in. To start it at boot without a login, run: loginctl enable-linger",
};

const launchd = {
	manager: "launchd",
	dir: () => path.join(os.homedir(), "Library", "LaunchAgents"),
	file: (name) => `${name}.plist`,
	content: (argv, info, name) => launchdPlist(argv, info, name, launchd.log(name)),
	log: (name) => path.join(os.homedir(), "Library", "Logs", `${name}.log`),
	logs: (name) => `tail ${launchd.log(name)}`,
	domain: () => `gui/${process.getuid()}`,
	check() {},
	async start(name) {
		const file = path.join(launchd.dir(), launchd.file(name));
		attempt("launchctl", ["bootout", `${launchd.domain()}/${name}`]);
		// launchd finishes a bootout after the command returns, and refuses the label until then.
		for (let i = 0; ; i++) {
			try { run("launchctl", ["bootstrap", launchd.domain(), file]); return; } catch (e) { if (i >= 9) throw e; }
			await sleep(500);
		}
	},
	stop(name) { attempt("launchctl", ["bootout", `${launchd.domain()}/${name}`]); },
	removed() {},
	running: (name) => /\bstate = running\b/.test(attempt("launchctl", ["print", `${launchd.domain()}/${name}`]) || ""),
	startsAt: () => "login",
	bootHint: "It starts when you log in.",
};

function backend(platform) {
	if (platform === "linux") return systemd;
	if (platform === "darwin") return launchd;
	throw new CliError(`relay service supports Linux with systemd and macOS; on this system start \`relay run\` with your own task scheduler (${DOCS})`);
}

const dataDir = () => path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "a2a-exposed", "relay-service");
/** One name per address: a character that a service name cannot hold becomes `_` and its code, so no two hosts share a name. */
export const serviceName = (url) => PREFIX + new URL(url).host.replace(/[^a-z0-9.-]/g, (c) => `_${c.charCodeAt(0).toString(16)}`);

/** The npx cache can be cleaned at any time, so a service gets its own copy of this version. */
function cliPath(cli) {
	if (!cli.split(path.sep).includes("_npx")) return cli;
	const dir = path.join(dataDir(), VERSION), bin = path.join(dir, "node_modules", "a2a-exposed", "bin", "a2a-exposed.mjs");
	if (fs.existsSync(bin)) return bin;
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	try { run("npm", ["install", "--prefix", dir, "--no-audit", "--no-fund", "--ignore-scripts", "--omit=dev", `a2a-exposed@${VERSION}`]); }
	catch { throw new CliError(`cannot install a2a-exposed@${VERSION} into ${dir}; check that npm works and the registry is reachable`); }
	if (!fs.existsSync(bin)) throw new CliError(`npm did not install a2a-exposed@${VERSION} into ${dir}`);
	return bin;
}

/** A PATH entry survives Node updates that replace a versioned directory. */
function nodePath() {
	const found = pathNode();
	return sameExecutable(found, process.execPath) ? found : process.execPath;
}

function installed(b) {
	let names = [];
	try { names = fs.readdirSync(b.dir()); } catch { /* no services yet */ }
	return names.filter((f) => f.startsWith(PREFIX) && b.file(f.replace(/\.[^.]+$/, "")) === f).sort().map((f) => {
		const name = f.replace(/\.[^.]+$/, ""), file = path.join(b.dir(), f);
		let info = {};
		try { info = JSON.parse(fs.readFileSync(file, "utf8").match(new RegExp(`${MARK}(\\{.*\\})`))[1]); } catch { /* edited by hand */ }
		return { name, running: b.running(name), url: info.url ?? null, localUrl: info.localUrl ?? null, tokenFile: info.tokenFile ?? null, version: info.version ?? null, file, logs: b.logs(name) };
	});
}

export async function relayService(action, o, { platform = process.platform, cli = CLI, settleMs = 2000 } = {}) {
	const allowed = { install: ["token-file", "local-url", "url", "json"], status: ["json"], uninstall: ["name", "json"] }[action];
	if (!allowed) throw new CliError("usage: relay service install|status|uninstall (see --help)");
	for (const key of Object.keys(o)) if (!allowed.includes(key)) throw new CliError(`unsupported relay service ${action} option --${key}`);
	const b = backend(platform);
	const print = (value, lines) => console.log(o.json ? JSON.stringify(value) : lines.join("\n"));
	if (action === "status") {
		const services = installed(b), startsAt = b.startsAt();
		return print({ manager: b.manager, startsAt, services }, services.length
			? services.map((s) => `${s.name}: ${s.running ? "running" : "stopped"}; ${s.url} -> ${s.localUrl}; starts at ${startsAt}; logs: ${s.logs}`)
			: ["no relay service is installed"]);
	}
	if (action === "uninstall") {
		const found = installed(b).find((s) => s.name === o.name);
		if (!found) throw new CliError("--name must be an installed service; list them with relay service status --json");
		b.stop(found.name); fs.unlinkSync(found.file); b.removed();
		if (b.running(found.name)) throw new CliError(`${found.name} is still running; stop it by hand`);
		if (!installed(b).length) fs.rmSync(dataDir(), { recursive: true, force: true });
		return print({ uninstalled: found.name, tokenFile: found.tokenFile }, [`${found.name} is removed. The connector stays enrolled; revoke it with relay revoke.`]);
	}
	if (!o["token-file"] || !o["local-url"]) throw new CliError("relay service install requires --token-file and --local-url");
	const tokenFile = path.resolve(o["token-file"]);
	if (!/^a2ar_[A-Za-z0-9_-]{43}$/.test(protectedToken(tokenFile))) throw new CliError("invalid relay credential; use the protected file from relay create");
	const url = relayEndpoint(o.url || baseUrl().replace(/^http/, "ws") + "/relay/connect"), localUrl = localDestination(o["local-url"]);
	if ([tokenFile, url, localUrl].some((v) => /[\u0000-\u001f\u007f]/.test(v))) throw new CliError("paths and URLs cannot contain control characters");
	b.check();
	const name = serviceName(url), file = path.join(b.dir(), b.file(name));
	const argv = [nodePath(), cliPath(cli), "relay", "run", "--url", url, "--local-url", localUrl, "--token-file", tokenFile];
	fs.mkdirSync(b.dir(), { recursive: true });
	fs.writeFileSync(file, b.content(argv, { url, localUrl, tokenFile, version: VERSION }, name), { mode: 0o600 });
	try { await b.start(name); }
	catch { throw new CliError(`${b.manager} could not start ${name}; the service file is ${file}. Logs: ${b.logs(name)}`); }
	await sleep(settleMs);
	if (!b.running(name)) throw new CliError(`${name} stopped right after it started; read its logs: ${b.logs(name)}`);
	const startsAt = b.startsAt();
	print({ installed: name, running: true, manager: b.manager, startsAt, file, logs: b.logs(name) }, [
		`${name} is running. Stop any other relay run for this address: only one connector can be active.`,
		startsAt === "boot" ? "It starts at boot." : b.bootHint,
		`Logs: ${b.logs(name)}`,
	]);
}
